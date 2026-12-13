import { biliClient, RiskControlError, AuthError } from './bili-api.js';
import {
  getConfig,
  getHistory,
  saveHistory,
  getTodayStats,
  recordParticipation,
  getDiscovered,
  saveDiscovered,
  appendLog
} from './store.js';
import { sleep } from './discovery.js';
import { sendWebhook } from './notify.js';

function randomInt(min, max) {
  const low = Math.max(500, Number(min) || 5000);
  const high = Math.max(low, Number(max) || low + 4000);
  return Math.floor(Math.random() * (high - low + 1)) + low;
}

function pickRandom(list, fallback) {
  if (!Array.isArray(list) || list.length === 0) return fallback;
  return list[Math.floor(Math.random() * list.length)];
}

async function ensureFollowTagId(tagName) {
  if (!tagName) return null;
  try {
    const tagsRes = await biliClient.getRelationTags();
    const list = tagsRes?.data || [];
    const existing = list.find((t) => t.name === tagName);
    if (existing) return existing.tagid;
    const createRes = await biliClient.createRelationTag(tagName);
    if (createRes?.code === 0 && createRes?.data?.tagid) {
      return createRes.data.tagid;
    }
  } catch {
    // non-fatal
  }
  return null;
}

export async function participateOne(item, config, followTagId) {
  const result = {
    repostDynId: '',
    followed: false,
    liked: false,
    commented: false,
    reserved: false
  };

  if (item.kind === 'reserve' && item.reserveSid) {
    const res = await biliClient.reserveEvent(item.reserveSid);
    if (res.code !== 0 && res.code !== 75086) { // 75086 = 已预约
      throw new Error(`预约失败 (code=${res.code}: ${res.message})`);
    }
    result.reserved = true;
    return result;
  }

  // 1. 关注 UP 主并归类到抽奖分组
  if (item.requirements?.needFollow && item.upUid && item.upUid !== biliClient.getUid()) {
    const followRes = await biliClient.followUser(item.upUid, 1);
    if (followRes.code === 0 || followRes.code === 22014 || followRes.code === 22002) {
      result.followed = true;
      if (followTagId) {
        await sleep(500);
        try {
          await biliClient.addUserToRelationTag(item.upUid, followTagId);
        } catch {
          // ignore tag assignment error
        }
      }
    }
    await sleep(randomInt(1200, 2500));
  }

  // 2. 点赞动态
  if (config.enableLike && item.dynId) {
    try {
      const likeRes = await biliClient.likeDynamic(item.dynId, 1);
      if (likeRes.code === 0) {
        result.liked = true;
      }
    } catch (err) {
      if (err instanceof RiskControlError || err instanceof AuthError) throw err;
    }
    await sleep(randomInt(1000, 2200));
  }

  // 3. 转发动态
  if (item.requirements?.needRepost !== false && item.dynId) {
    const text = pickRandom(config.repostTexts, '转发动态');
    const repostRes = await biliClient.repostDynamic(item.dynId, text);
    if (repostRes.code !== 0) {
      throw new Error(`转发失败 (code=${repostRes.code}: ${repostRes.message})`);
    }
    result.repostDynId = String(repostRes?.data?.dyn_id_str || repostRes?.data?.dyn_id || '');
    await sleep(randomInt(1200, 2600));
  }

  // 4. 评论动态（仅在抽奖要求评论时执行）
  if (item.requirements?.needComment && item.commentIdStr) {
    const msg = pickRandom(config.commentTexts, '支持一下，希望中奖！');
    try {
      const replyRes = await biliClient.commentDynamic(item.commentIdStr, item.commentType || 17, msg);
      if (replyRes.code === 0) {
        result.commented = true;
      }
    } catch (err) {
      if (err instanceof RiskControlError || err instanceof AuthError) throw err;
    }
  }

  return result;
}

export async function participateBatch(targetItems, options = {}) {
  const config = getConfig();
  const onProgress = options.onProgress || (() => {});
  const shouldStop = options.shouldStop || (() => false);

  const user = await biliClient.getNavInfo();
  if (!user) {
    throw new AuthError('未登录或 Cookie 已过期，请先扫码登录');
  }

  const followTagId = await ensureFollowTagId(config.followTagName);
  const summary = {
    attempted: 0,
    succeeded: 0,
    skipped: 0,
    failed: 0,
    stoppedReason: ''
  };

  for (const item of targetItems) {
    if (shouldStop()) {
      summary.stoppedReason = '用户手动停止';
      break;
    }

    const history = getHistory();
    if (history.participated[item.uniqueKey] || item.alreadyParticipated) {
      summary.skipped += 1;
      continue;
    }

    const todayStats = getTodayStats(history);
    if (item.kind === 'reserve' && todayStats.reserve >= config.dailyMaxReserve) {
      summary.skipped += 1;
      continue;
    }
    if (item.kind !== 'reserve' && todayStats.dynamic >= config.dailyMaxDynamic) {
      onProgress(`已达到今日动态抽奖上限 (${config.dailyMaxDynamic})，自动停止动态转发以防风控`);
      summary.stoppedReason = '达到今日动态上限';
      // 仅跳过动态，预约抽奖仍可继续
      continue;
    }

    summary.attempted += 1;
    onProgress(`正在参与 [${item.kind === 'reserve' ? '预约' : '互动'}] ${item.upName}: ${item.title}`);

    try {
      const result = await participateOne(item, config, followTagId);
      recordParticipation(item, result);
      item.alreadyParticipated = true;
      summary.succeeded += 1;
      appendLog('info', `参与成功: [${item.upName}] ${item.title}`, {
        kind: item.kind,
        url: item.url,
        repostDynId: result.repostDynId
      });
    } catch (err) {
      if (err instanceof RiskControlError) {
        summary.failed += 1;
        summary.stoppedReason = err.message;
        appendLog('error', `风控熔断: ${err.message}`);
        onProgress(`⚠️ ${err.message}`);
        break;
      }
      if (err instanceof AuthError) {
        summary.failed += 1;
        summary.stoppedReason = err.message;
        appendLog('error', `登录失效: ${err.message}`);
        break;
      }
      summary.failed += 1;
      appendLog('warn', `参与失败 [${item.upName}] ${item.title}: ${err.message}`);
      onProgress(`跳过失败项: ${err.message}`);
    }

    // 更新已发现列表中的参与状态
    const discovered = getDiscovered();
    if (discovered.items?.length) {
      for (const d of discovered.items) {
        if (d.uniqueKey === item.uniqueKey) {
          d.alreadyParticipated = true;
        }
      }
      saveDiscovered(discovered.items);
    }

    // 随机拟人延迟
    const delay = item.kind === 'reserve'
      ? randomInt(1500, 3500)
      : randomInt(config.minDelayMs, config.maxDelayMs);
    onProgress(`等待 ${(delay / 1000).toFixed(1)} 秒后继续...`);
    await sleep(delay);
  }

  appendLog(
    'info',
    `本轮执行结束：成功 ${summary.succeeded}，跳过 ${summary.skipped}，失败 ${summary.failed}${summary.stoppedReason ? `（${summary.stoppedReason}）` : ''}`,
    summary
  );
  return summary;
}

export async function checkWinnings(options = {}) {
  const onProgress = options.onProgress || (() => {});
  const user = await biliClient.getNavInfo();
  if (!user) {
    throw new AuthError('未登录，请先扫码登录');
  }
  const myUid = String(user.mid);
  const history = getHistory();
  const nowSec = Math.floor(Date.now() / 1000);
  const newWins = [];

  // 1. 核验所有已到开奖时间的官方互动抽奖结果
  const toCheck = Object.values(history.participated).filter(
    (entry) =>
      entry.kind === 'official' &&
      entry.dynId &&
      !entry.winChecked &&
      entry.lotteryTime > 0 &&
      entry.lotteryTime < nowSec
  );

  onProgress(`正在核验 ${toCheck.length} 条已开奖的官方互动抽奖...`);
  for (const entry of toCheck) {
    try {
      const res = await biliClient.getLotteryNotice(entry.dynId, 1);
      if (res?.code === 0 && res?.data?.status !== 0 && res?.data?.lottery_result) {
        const lr = res.data.lottery_result;
        const winners = [
          ...(lr.first_prize_result || []).map((w) => ({ ...w, tier: '一等奖', prize: res.data.first_prize_cmt })),
          ...(lr.second_prize_result || []).map((w) => ({ ...w, tier: '二等奖', prize: res.data.second_prize_cmt })),
          ...(lr.third_prize_result || []).map((w) => ({ ...w, tier: '三等奖', prize: res.data.third_prize_cmt }))
        ];
        const hit = winners.find((w) => String(w.uid) === myUid);
        entry.winChecked = true;
        if (hit) {
          entry.won = true;
          const winRecord = {
            id: `win_${entry.dynId}`,
            type: 'official_lottery',
            title: `${hit.tier}: ${hit.prize || entry.title}`,
            upName: entry.upName,
            url: entry.url,
            detectedAt: new Date().toISOString()
          };
          if (!history.wins.some((w) => w.id === winRecord.id)) {
            history.wins.unshift(winRecord);
            newWins.push(winRecord);
          }
        }
      }
      await sleep(300);
    } catch {
      // ignore individual error
    }
  }

  // 2. 扫描未读消息、@提醒和私信中疑似中奖通知
  let unreadSummary = { at: 0, reply: 0, sysMsg: 0, suspiciousMessages: [] };
  try {
    const unread = await biliClient.getUnreadMessages();
    if (unread?.code === 0 && unread?.data) {
      unreadSummary.at = unread.data.at || 0;
      unreadSummary.reply = unread.data.reply || 0;
      unreadSummary.sysMsg = unread.data.sys_msg || 0;
    }

    const atRes = await biliClient.getAtMessages();
    const atItems = atRes?.data?.items || [];
    for (const m of atItems.slice(0, 15)) {
      const content = m?.item?.source_content || m?.item?.title || '';
      if (/中奖|恭喜|获奖|抽中|领奖|收货地址/.test(content)) {
        unreadSummary.suspiciousMessages.push({
          source: '@我的',
          sender: m?.user?.nickname || '系统',
          content: content.slice(0, 120),
          url: m?.item?.uri || 'https://message.bilibili.com/#/at'
        });
      }
    }

    const sessRes = await biliClient.getPrivateSessions();
    const sessions = sessRes?.data?.session_list || [];
    for (const s of sessions.slice(0, 15)) {
      const rawContent = s?.last_msg?.content || '';
      if (/中奖|恭喜|获奖|抽中|领奖|收货地址|互动抽奖/.test(rawContent)) {
        unreadSummary.suspiciousMessages.push({
          source: '私信',
          sender: `UID:${s.talker_id}`,
          content: rawContent.slice(0, 120),
          url: 'https://message.bilibili.com/#/whisper'
        });
      }
    }
  } catch (err) {
    appendLog('warn', `消息检测部分失败: ${err.message}`);
  }

  saveHistory(history);

  if (newWins.length > 0) {
    const msg = newWins.map((w) => `- ${w.title} (UP: ${w.upName}) ${w.url}`).join('\n');
    appendLog('info', `🎉 检测到 ${newWins.length} 条新中奖记录！`, newWins);
    await sendWebhook('🎉 BiliRaffle 中奖提醒', msg);
  } else {
    appendLog('info', `中奖检测完成：核验 ${toCheck.length} 条已开奖动态，暂无新中奖`);
  }

  return {
    checkedCount: toCheck.length,
    newWins,
    allWins: history.wins,
    unreadSummary
  };
}

export async function cleanExpired({ unfollow = true, deleteRepost = true, onProgress = () => {} } = {}) {
  const user = await biliClient.getNavInfo();
  if (!user) {
    throw new AuthError('未登录，请先扫码登录');
  }
  const history = getHistory();
  const nowSec = Math.floor(Date.now() / 1000);
  const expired = Object.values(history.participated).filter(
    (entry) =>
      !entry.cleaned &&
      !entry.won &&
      entry.kind !== 'reserve' &&
      entry.lotteryTime > 0 &&
      entry.lotteryTime < nowSec - 3600
  );

  const config = getConfig();
  const priorityUidSet = new Set((config.priorityUids || []).map(String));

  // 统计仍未开奖的 UP 主，避免误取关还在等开奖的 UP，同时保护重点关注官方号不被取关
  const activeUpUids = new Set(
    Object.values(history.participated)
      .filter((e) => e.lotteryTime === 0 || e.lotteryTime >= nowSec - 3600)
      .map((e) => e.upUid)
  );
  for (const uid of priorityUidSet) {
    activeUpUids.add(uid);
  }

  const stats = { totalExpired: expired.length, deletedReposts: 0, unfollowed: 0, failed: 0 };

  for (const entry of expired) {
    onProgress(`清理已开奖: [${entry.upName}] ${entry.title}`);
    try {
      if (deleteRepost && entry.repostDynId) {
        const res = await biliClient.removeDynamic(entry.repostDynId);
        if (res.code === 0 || res.code === 4101135) {
          stats.deletedReposts += 1;
        }
        await sleep(1200);
      }
      if (unfollow && entry.followed && entry.upUid && !activeUpUids.has(entry.upUid)) {
        const res = await biliClient.followUser(entry.upUid, 2);
        if (res.code === 0) {
          stats.unfollowed += 1;
        }
        await sleep(1200);
      }
      entry.cleaned = true;
    } catch (err) {
      stats.failed += 1;
      if (err instanceof RiskControlError) {
        appendLog('error', `清理触发风控已暂停: ${err.message}`);
        break;
      }
    }
  }

  saveHistory(history);
  appendLog(
    'info',
    `过期清理完成：删除转发 ${stats.deletedReposts} 条，取关 ${stats.unfollowed} 人`,
    stats
  );
  return stats;
}
