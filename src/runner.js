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
  } catch (err) {
    if (err instanceof RiskControlError || err instanceof AuthError) throw err;
    // 普通失败（如分组接口不可用）不阻塞参与流程
  }
  return null;
}

export async function participateOne(item, config, followTagId) {
  const result = {
    repostDynId: '',
    followed: false,
    followedByTool: false,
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
    if (followRes.code === 0) {
      result.followed = true;
      result.followedByTool = true;
      if (followTagId) {
        await sleep(500);
        try {
          await biliClient.addUserToRelationTag(item.upUid, followTagId);
        } catch (err) {
          if (err instanceof RiskControlError || err instanceof AuthError) throw err;
          // ignore non-critical tag assignment error
        }
      }
    } else if (followRes.code === 22014) {
      // 已经关注：不算本次新关注，清理阶段也不应取关用户原本就关注的 UP 主
      result.followed = false;
    } else {
      // 22002（隐私设置/被拉黑无法关注）等错误不能当作成功，否则后续转发/评论都白做
      throw new Error(`关注失败 (code=${followRes.code}: ${followRes.message || '未知错误'})`);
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
      } else if (item.requirements?.needRepost === false) {
        throw new Error(`评论失败 (code=${replyRes.code}: ${replyRes.message || '未知错误'})`);
      }
    } catch (err) {
      if (err instanceof RiskControlError || err instanceof AuthError) {
        // 仅当转发等主操作确实已完成时才附带 partialResult，避免纯评论抽奖失败被误记成功
        if (result.repostDynId) {
          err.partialResult = { ...result };
        }
        throw err;
      }
      if (item.requirements?.needRepost === false) {
        throw err;
      }
    }
  }

  return result;
}

function markDiscoveredParticipated(uniqueKey) {
  const discovered = getDiscovered();
  if (!Array.isArray(discovered.items) || !discovered.items.length) return;
  let changed = false;
  for (const d of discovered.items) {
    if (d.uniqueKey === uniqueKey && !d.alreadyParticipated) {
      d.alreadyParticipated = true;
      changed = true;
    }
  }
  if (changed) saveDiscovered(discovered.items);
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
    atSkipped: 0,
    failed: 0,
    stoppedReason: ''
  };
  let dynamicLimitNotified = false;
  let reserveLimitNotified = false;
  let atLimitNotified = false;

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
    // 要求 @好友 的抽奖无法自动完成（工具没有可用的好友列表），明确跳过，避免白转发/白评论
    if (Number(item.requirements?.atNum || 0) > 0) {
      summary.skipped += 1;
      summary.atSkipped += 1;
      appendLog('warn', `已跳过要求@好友的抽奖 [${item.upName}] ${item.title}`);
      if (!atLimitNotified) {
        atLimitNotified = true;
        onProgress('部分抽奖要求 @好友，工具无法自动完成，已跳过这些项目');
      }
      continue;
    }

    const todayStats = getTodayStats(history);
    if (item.kind === 'reserve' && todayStats.reserve >= config.dailyMaxReserve) {
      summary.skipped += 1;
      if (!reserveLimitNotified) {
        reserveLimitNotified = true;
        onProgress(`已达到今日预约抽奖上限 (${config.dailyMaxReserve})，自动跳过预约项`);
      }
      continue;
    }
    if (item.kind !== 'reserve' && todayStats.dynamic >= config.dailyMaxDynamic) {
      summary.skipped += 1;
      if (!dynamicLimitNotified) {
        dynamicLimitNotified = true;
        onProgress(`已达到今日动态抽奖上限 (${config.dailyMaxDynamic})，自动跳过动态转发以防风控`);
      }
      if (!summary.stoppedReason) summary.stoppedReason = '达到今日动态上限';
      // 仅跳过动态，预约抽奖仍可继续
      continue;
    }

    summary.attempted += 1;
    onProgress(`正在参与 [${item.kind === 'reserve' ? '预约' : '互动'}] ${item.upName}: ${item.title}`);

    try {
      const result = await participateOne(item, config, followTagId);
      recordParticipation(item, result);
      markDiscoveredParticipated(item.uniqueKey);
      item.alreadyParticipated = true;
      summary.succeeded += 1;
      appendLog('info', `参与成功: [${item.upName}] ${item.title}`, {
        kind: item.kind,
        url: item.url,
        repostDynId: result.repostDynId
      });
    } catch (err) {
      if (err?.partialResult) {
        // 转发等主操作已经成功，记录为已参与；后续风控/登录错误仍然需要熔断
        recordParticipation(item, err.partialResult);
        markDiscoveredParticipated(item.uniqueKey);
        item.alreadyParticipated = true;
        summary.succeeded += 1;
        appendLog('warn', `主操作已成功但后续步骤失败，已记录参与: [${item.upName}] ${item.title}: ${err.message}`, {
          kind: item.kind,
          url: item.url,
          repostDynId: err.partialResult.repostDynId || ''
        });
      }
      if (err instanceof RiskControlError) {
        if (!err.partialResult) summary.failed += 1;
        summary.stoppedReason = err.message;
        appendLog('error', `风控熔断: ${err.message}`);
        onProgress(`⚠️ ${err.message}`);
        break;
      }
      if (err instanceof AuthError) {
        if (!err.partialResult) summary.failed += 1;
        summary.stoppedReason = err.message;
        appendLog('error', `登录失效: ${err.message}`);
        onProgress(`⚠️ ${err.message}`);
        break;
      }
      if (!err?.partialResult) {
        summary.failed += 1;
        appendLog('warn', `参与失败 [${item.upName}] ${item.title}: ${err.message}`);
        onProgress(`跳过失败项: ${err.message}`);
      }
    }

    // 随机拟人延迟（最后一条之后不再空等）
    if (item !== targetItems[targetItems.length - 1]) {
      const delay = item.kind === 'reserve'
        ? randomInt(1500, 3500)
        : randomInt(config.minDelayMs, config.maxDelayMs);
      onProgress(`等待 ${(delay / 1000).toFixed(1)} 秒后继续...`);
      await sleep(delay, shouldStop);
      if (shouldStop()) {
        summary.stoppedReason = '用户手动停止';
        break;
      }
    }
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
  const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : () => false;
  const user = await biliClient.getNavInfo();
  if (!user) {
    throw new AuthError('未登录，请先扫码登录');
  }
  const myUid = String(user.mid);
  const history = getHistory();
  const nowSec = Math.floor(Date.now() / 1000);
  const newWins = [];
  let checkedCount = 0;
  let stopped = false;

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
  try {
    for (const entry of toCheck) {
      if (shouldStop()) {
        stopped = true;
        break;
      }
      try {
        const res = await biliClient.getLotteryNotice(entry.dynId, 1);
        if (res?.code === 0 && res?.data?.status !== 0 && res?.data?.lottery_result) {
          const lr = res.data.lottery_result;
          const winners = [
            ...(lr.first_prize_result || []).map((w) => ({ ...w, tier: '一等奖', prize: res.data.first_prize_cmt })),
            ...(lr.second_prize_result || []).map((w) => ({ ...w, tier: '二等奖', prize: res.data.second_prize_cmt })),
            ...(lr.third_prize_result || []).map((w) => ({ ...w, tier: '三等奖', prize: res.data.third_prize_cmt }))
          ];
          const hit = winners.find((w) => {
            const uid = w?.uid ?? w?.mid;
            return uid !== undefined && uid !== null && String(uid) === myUid;
          });
          entry.winChecked = true;
          checkedCount += 1;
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
        } else if (
          res?.code === -404 ||
          res?.code === 4101131 ||
          (res?.code === 0 && res?.data?.status === 2 && !res?.data?.lottery_result)
        ) {
          // 动态已删除或官方抽奖已取消，标记已检查避免每次重复请求
          entry.winChecked = true;
        }
      } catch (err) {
        if (err instanceof RiskControlError || err instanceof AuthError) throw err;
        appendLog('warn', `开奖结果核验失败 [${entry.upName}] ${entry.title}: ${err.message}`);
      }
      await sleep(300, shouldStop);
    }

    // 2. 扫描未读消息、@提醒和私信中疑似中奖通知
    let unreadSummary = { at: 0, reply: 0, sysMsg: 0, suspiciousMessages: [] };
    if (!shouldStop()) {
      try {
        const unread = await biliClient.getUnreadMessages();
        if (unread?.code === 0 && unread?.data) {
          unreadSummary.at = unread.data.at || 0;
          unreadSummary.reply = unread.data.reply || 0;
          unreadSummary.sysMsg = unread.data.sys_msg || 0;
        }

        if (!shouldStop()) {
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
        }

        if (!shouldStop()) {
          const sessRes = await biliClient.getPrivateSessions();
          const sessions = sessRes?.data?.session_list || [];
          for (const s of sessions.slice(0, 15)) {
            let rawContent = s?.last_msg?.content || '';
            try {
              const parsed = JSON.parse(rawContent);
              if (parsed && typeof parsed.content === 'string') rawContent = parsed.content;
            } catch {
              // keep raw string if not JSON
            }
            if (/中奖|恭喜|获奖|抽中|领奖|收货地址|互动抽奖/.test(rawContent)) {
              unreadSummary.suspiciousMessages.push({
                source: '私信',
                sender: `UID:${s.talker_id}`,
                content: rawContent.slice(0, 120),
                url: 'https://message.bilibili.com/#/whisper'
              });
            }
          }
        }
      } catch (err) {
        if (err instanceof RiskControlError || err instanceof AuthError) throw err;
        appendLog('warn', `消息检测部分失败: ${err.message}`);
      }
    }
    if (shouldStop()) stopped = true;
    saveHistory(history);

    if (newWins.length > 0 || unreadSummary.suspiciousMessages.length > 0) {
      const parts = [];
      if (newWins.length > 0) {
        parts.push(newWins.map((w) => `- ${w.title} (UP: ${w.upName}) ${w.url}`).join('\n'));
        appendLog('info', `🎉 检测到 ${newWins.length} 条新中奖记录！`, newWins);
      }
      if (unreadSummary.suspiciousMessages.length > 0) {
        parts.push('疑似中奖消息：\n' + unreadSummary.suspiciousMessages.map((m) => `- [${m.source}] ${m.sender}: ${m.content}`).join('\n'));
        appendLog('warn', `📩 发现 ${unreadSummary.suspiciousMessages.length} 条疑似中奖消息`, unreadSummary.suspiciousMessages);
      }
      await sendWebhook('🎉 BiliRaffle 中奖提醒', parts.join('\n\n'));
    } else if (stopped) {
      appendLog('info', `中奖检测已停止：已核验 ${checkedCount} 条，暂无新中奖`);
    } else {
      appendLog('info', `中奖检测完成：核验 ${checkedCount} 条已开奖动态，暂无新中奖`);
    }

    return {
      checkedCount,
      newWins,
      allWins: history.wins,
      unreadSummary,
      stopped
    };
  } catch (err) {
    // 把已经核验出的结果先落盘，再向上抛出风控/登录错误
    saveHistory(history);
    throw err;
  }
}

export async function cleanExpired({
  unfollow = true,
  deleteRepost = true,
  onProgress = () => {},
  shouldStop = () => false
} = {}) {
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

  // 统计仍未开奖或已中奖的 UP 主，避免误取关还在等开奖或曾经中奖的 UP，同时保护重点关注官方号
  const activeUpUids = new Set(
    Object.values(history.participated)
      .filter((e) => e.kind !== 'reserve' && (e.won === true || (!e.cleaned && (e.lotteryTime === 0 || e.lotteryTime >= nowSec - 3600))))
      .map((e) => String(e.upUid || ''))
      .filter(Boolean)
  );
  for (const uid of priorityUidSet) {
    activeUpUids.add(uid);
  }

  const stats = { totalExpired: expired.length, deletedReposts: 0, unfollowed: 0, failed: 0, stopped: false };
  const unfollowedUids = new Set();

  try {
    for (const entry of expired) {
      if (shouldStop()) {
        stats.stopped = true;
        break;
      }
      onProgress(`清理已开奖: [${entry.upName}] ${entry.title}`);
      try {
        let entryOk = true;
        if (deleteRepost && entry.repostDynId) {
          const res = await biliClient.removeDynamic(entry.repostDynId);
          if (res.code === 0 || res.code === 4101135) {
            stats.deletedReposts += 1;
            // 转发已删除，清掉 repostDynId，避免下次清理重复计数或因中途停止而重复删除
            entry.repostDynId = '';
          } else {
            entryOk = false;
            stats.failed += 1;
            appendLog('warn', `删除转发失败 [${entry.upName}] ${entry.title}: code=${res.code} ${res.message || ''}`.trim());
          }
          await sleep(1200, shouldStop);
          if (shouldStop()) {
            stats.stopped = true;
            break;
          }
        }
        // 只取关能够确认是工具新关注的 UP 主；历史旧记录没有 followedByTool 标记，保守起见不自动取关
        if (unfollow && entry.followedByTool === true && entry.upUid && !activeUpUids.has(String(entry.upUid))) {
          const uid = String(entry.upUid);
          // 同一个 UP 可能对应多条已开奖记录，只取关一次
          if (!unfollowedUids.has(uid)) {
            const res = await biliClient.followUser(uid, 2);
            if (res.code === 0) {
              stats.unfollowed += 1;
              unfollowedUids.add(uid);
            } else {
              entryOk = false;
              stats.failed += 1;
              appendLog('warn', `取关失败 [${entry.upName}] ${entry.title}: code=${res.code} ${res.message || ''}`.trim());
            }
            await sleep(1200, shouldStop);
          }
        }
        if (entryOk) entry.cleaned = true;
        saveHistory(history);
      } catch (err) {
        if (err instanceof RiskControlError || err instanceof AuthError) throw err;
        stats.failed += 1;
        appendLog('warn', `清理失败 [${entry.upName}] ${entry.title}: ${err.message}`);
      }
    }
  } catch (err) {
    saveHistory(history);
    if (err instanceof RiskControlError) {
      appendLog('error', `清理触发风控已暂停: ${err.message}`);
    } else if (err instanceof AuthError) {
      appendLog('error', `清理时登录失效已暂停: ${err.message}`);
    }
    throw err;
  }

  saveHistory(history);
  appendLog(
    'info',
    `过期清理${stats.stopped ? '已停止' : '完成'}：删除转发 ${stats.deletedReposts} 条，取关 ${stats.unfollowed} 人`,
    stats
  );
  return stats;
}
