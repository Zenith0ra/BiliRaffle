import { biliClient, RiskControlError, AuthError } from './bili-api.js';
import { getConfig, getHistory, saveDiscovered, appendLog } from './store.js';

export function sleep(ms, shouldStop) {
  if (typeof shouldStop !== 'function') {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  return new Promise((resolve) => {
    let remaining = Math.max(0, ms);
    const step = () => {
      if (shouldStop() || remaining <= 0) {
        resolve();
        return;
      }
      const chunk = Math.min(remaining, 200);
      remaining -= chunk;
      setTimeout(step, chunk);
    };
    step();
  });
}

export function extractDynamicIdsFromText(text) {
  if (!text) return [];
  const ids = new Set();
  const patterns = [
    /t\.bilibili\.com\/(\d{15,22})/g,
    /bilibili\.com\/opus\/(\d{15,22})/g,
    /m\.bilibili\.com\/dynamic\/(\d{15,22})/g,
    /dynamic_id["'=:\s]+(\d{15,22})/g
  ];
  for (const regex of patterns) {
    let match;
    while ((match = regex.exec(text)) !== null) {
      ids.add(match[1]);
    }
  }
  return [...ids];
}

function getDynamicText(dynItem) {
  const modDyn = dynItem?.modules?.module_dynamic;
  if (!modDyn) return '';
  const descText = modDyn.desc?.text || '';
  const opusText = modDyn.major?.opus?.summary?.text || '';
  const opusTitle = modDyn.major?.opus?.title || '';
  return [opusTitle, descText, opusText].filter(Boolean).join('\n').trim();
}

function hasLotteryRichText(dynItem) {
  const nodes = dynItem?.modules?.module_dynamic?.desc?.rich_text_nodes
    || dynItem?.modules?.module_dynamic?.major?.opus?.summary?.rich_text_nodes
    || [];
  return nodes.some((n) => n.type === 'RICH_TEXT_NODE_TYPE_LOTTERY');
}

function extractReserveCard(dynItem) {
  const additional = dynItem?.modules?.module_dynamic?.additional;
  if (!additional || additional.type !== 'ADDITIONAL_TYPE_RESERVE') return null;
  const reserve = additional.reserve;
  if (!reserve || !reserve.rid) return null;

  // 过滤已结束/已过期/不可预约的旧预约活动
  const nowSec = Math.floor(Date.now() / 1000);
  if (reserve.etime && Number(reserve.etime) < nowSec) return null;
  if (reserve.state === -1 || reserve.button?.status === 3) return null;

  const title = reserve.title || '';
  const desc1 = reserve.desc1?.text || '';
  const desc2 = reserve.desc2?.text || '';
  const desc3 = reserve.desc3?.text || '';
  const btnText = reserve.button?.uncheck?.text || reserve.button?.check?.text || '';
  if (/已结束|查看回放|已取消/.test(`${desc1} ${desc2} ${btnText}`)) return null;

  const combined = `${title} ${desc1} ${desc2} ${desc3}`;
  const isLotteryReserve =
    Boolean(reserve.desc3?.jump_url?.includes('lottery')) ||
    /预约有奖|抽奖|赢|送|好礼|福利/.test(combined);

  if (!isLotteryReserve) return null;

  return {
    sid: String(reserve.rid),
    title: title || desc3 || '预约抽奖',
    prizeText: desc3 || desc1 || title,
    alreadyReserved: reserve.button?.status === 2,
    upMid: String(reserve.up_mid || dynItem?.modules?.module_author?.mid || ''),
    upName: dynItem?.modules?.module_author?.name || '未知UP主',
    dynId: String(dynItem?.id_str || ''),
    reserveTotal: reserve.reserve_total || 0
  };
}

function normalizeDynamicNode(item) {
  // 如果是转发动态，取被转发的原动态
  if (item?.type === 'DYNAMIC_TYPE_FORWARD' && item?.orig) {
    return item.orig;
  }
  return item;
}

function containsBlockedKeyword(text, blockKeywords) {
  if (!text || !blockKeywords?.length) return false;
  const lower = text.toLowerCase();
  return blockKeywords.some((kw) => kw && lower.includes(String(kw).toLowerCase()));
}

export function isPriorityRaffle(upUid, text, config) {
  const uid = String(upUid || '');
  if (uid && (config.priorityUids || []).some((id) => String(id) === uid)) return true;
  if (!text || !config.priorityKeywords?.length) return false;
  const lower = text.toLowerCase();
  return config.priorityKeywords.some((kw) => kw && lower.includes(String(kw).toLowerCase()));
}

function parseLotteryRequirements(noticeData, text) {
  const needFollow = true; // 绝大多数官方互动抽奖要求关注UP主
  // 官方互动抽奖默认必须转发；lottery_feed_limit 的接口含义不稳定，不再据此判断
  const needRepost = noticeData ? true : /转发/.test(text);
  const needComment = /评论|留言|带话题|回复/.test(text) && !/无需评论|不用评论/.test(text);
  const atNum = Number(noticeData?.lottery_at_num || 0);
  return { needFollow, needRepost, needComment, atNum };
}

function extractPrizesFromNotice(notice) {
  const prizes = [];
  if (notice?.first_prize_cmt) {
    prizes.push(`一等奖: ${notice.first_prize_cmt} ×${notice.first_prize || 1}`);
  }
  if (notice?.second_prize_cmt) {
    prizes.push(`二等奖: ${notice.second_prize_cmt} ×${notice.second_prize || 1}`);
  }
  if (notice?.third_prize_cmt) {
    prizes.push(`三等奖: ${notice.third_prize_cmt} ×${notice.third_prize || 1}`);
  }
  return prizes;
}

export async function verifyDynamicCandidate(dynId, prefetchedItem, sourceName, config, history, onProgress, shouldStop) {
  const results = [];
  let item = prefetchedItem;
  const stopped = () => typeof shouldStop === 'function' && shouldStop();
  if (stopped()) return results;

  if (!item) {
    try {
      const detailRes = await biliClient.getDynamicDetail(dynId);
      item = detailRes?.data?.item;
    } catch (err) {
      if (err instanceof RiskControlError || err instanceof AuthError) throw err;
      return results;
    }
  }

  if (!item) return results;
  item = normalizeDynamicNode(item);
  const realDynId = String(item.id_str || dynId);
  if (!realDynId) return results;

  const author = item.modules?.module_author || {};
  const upUid = String(author.mid || '');
  const upName = author.name || '未知UP主';
  const text = getDynamicText(item);
  const basic = item.basic || {};
  const commentIdStr = String(basic.comment_id_str || '');
  const commentType = Number(basic.comment_type || 17);

  if (stopped()) return results;
  if ((config.blockUids || []).some((id) => String(id) === upUid)) {
    return results;
  }

  // 1. 检查预约抽奖卡片（零动态污染，优先收集）
  if (config.enableReserve) {
    const reserve = extractReserveCard(item);
    if (reserve) {
      const uniqueKey = `reserve_${reserve.sid}`;
      const combinedReserveText = `${reserve.title} ${reserve.prizeText} ${reserve.upName} ${text}`;
      const priority = isPriorityRaffle(reserve.upMid || upUid, combinedReserveText, config);
      if (priority || !containsBlockedKeyword(combinedReserveText, config.blockKeywords)) {
        results.push({
          uniqueKey,
          kind: 'reserve',
          isPriority: priority,
          dynId: realDynId,
          reserveSid: reserve.sid,
          title: reserve.title.slice(0, 80),
          text: text.slice(0, 200),
          prizes: [reserve.prizeText],
          upUid: reserve.upMid || upUid,
          upName: reserve.upName || upName,
          lotteryTime: Number(reserve.etime || 0),
          source: sourceName,
          url: `https://t.bilibili.com/${realDynId}`,
          requirements: {
            needReserve: true,
            needFollow: false,
            needRepost: false,
            needComment: false,
            atNum: 0
          },
          alreadyParticipated: reserve.alreadyReserved || Boolean(history.participated[uniqueKey])
        });
      }
    }
  }

  // 2. 检查官方互动抽奖 (lottery_notice)
  const priorityBase = isPriorityRaffle(upUid, `${upName} ${text}`, config);
  const looksLikeLottery =
    hasLotteryRichText(item) ||
    /互动抽奖|抽奖|揪|送出|抽\d+|转发.*抽|评论.*抽/.test(text);

  if (!looksLikeLottery && sourceName !== '手动导入') {
    return results;
  }

  if (!priorityBase && containsBlockedKeyword(text, config.blockKeywords)) {
    return results;
  }

  let noticeData = null;
  if (stopped()) return results;
  try {
    const noticeRes = await biliClient.getLotteryNotice(realDynId, 1);
    if (noticeRes?.code === 0 && noticeRes?.data?.lottery_id) {
      noticeData = noticeRes.data;
    }
  } catch (err) {
    if (err instanceof RiskControlError || err instanceof AuthError) throw err;
  }
  if (stopped()) return results;

  const nowSec = Math.floor(Date.now() / 1000);
  const maxAheadSec = (config.maxLotteryDaysAhead || 45) * 86400;

  if (noticeData) {
    // status: 0=未开奖, 1/2=已开奖
    if (noticeData.status !== 0) {
      return results;
    }
    const lotteryTime = Number(noticeData.lottery_time || 0);
    if (lotteryTime > 0 && (lotteryTime <= nowSec || lotteryTime - nowSec > maxAheadSec)) {
      return results;
    }

    const prizes = extractPrizesFromNotice(noticeData);
    const prizeSummary = prizes.join(' / ');
    const priority = priorityBase || isPriorityRaffle(upUid, `${upName} ${prizeSummary} ${text}`, config);
    if (!priority && containsBlockedKeyword(prizeSummary, config.blockKeywords)) {
      return results;
    }

    const reqs = parseLotteryRequirements(noticeData, text);
    // 需要 @好友 的抽奖小号通常没有合适好友，可标记出来；此处仅当 atNum === 0 时自动参与，或保留提醒
    const uniqueKey = `dyn_${realDynId}`;
    results.push({
      uniqueKey,
      kind: 'official',
      isPriority: priority,
      dynId: realDynId,
      commentIdStr,
      commentType,
      title: (prizes[0] || text.split('\n')[0] || '官方互动抽奖').slice(0, 80),
      text: text.slice(0, 220),
      prizes,
      upUid,
      upName,
      lotteryTime,
      source: sourceName,
      url: `https://t.bilibili.com/${realDynId}`,
      requirements: {
        ...reqs,
        needReserve: false
      },
      alreadyParticipated: Boolean(history.participated[uniqueKey])
    });
    if (onProgress) onProgress(`核验通过${priority ? '【重点优先】' : ''}官方抽奖: ${upName} - ${prizes[0] || realDynId}`);
    return results;
  }

  // 3. 非官方普通动态抽奖（仅在关闭 officialOnly 时收录）
  if (!config.officialOnly && /抽奖|转发.*送|评论.*送/.test(text)) {
    const uniqueKey = `dyn_${realDynId}`;
    const reqs = parseLotteryRequirements(null, text);
    results.push({
      uniqueKey,
      kind: 'keyword',
      isPriority: priorityBase,
      dynId: realDynId,
      commentIdStr,
      commentType,
      title: (text.split('\n')[0] || '普通动态抽奖').slice(0, 80),
      text: text.slice(0, 220),
      prizes: ['非官方普通抽奖（见动态正文）'],
      upUid,
      upName,
      lotteryTime: 0,
      source: sourceName,
      url: `https://t.bilibili.com/${realDynId}`,
      requirements: {
        ...reqs,
        needReserve: false
      },
      alreadyParticipated: Boolean(history.participated[uniqueKey])
    });
  }

  return results;
}

export async function discoverAllRaffles(options = {}) {
  const config = getConfig();
  const history = getHistory();
  const onProgress = options.onProgress || (() => {});
  const manualUrls = options.manualUrls || [];
  const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : () => false;
  let stopped = false;
  const isStopped = () => {
    if (!stopped && shouldStop()) stopped = true;
    return stopped;
  };

  const candidateMap = new Map(); // dynId -> { item, source }
  const stats = {
    articlesScanned: 0,
    topicsScanned: 0,
    uidsScanned: 0,
    followingScanned: 0,
    rawCandidates: 0,
    verifiedCount: 0,
    riskStopped: false,
    stopped: false
  };

  const addCandidate = (dynId, item, source) => {
    const id = String(dynId || item?.id_str || '');
    if (!id) return;
    if (!candidateMap.has(id)) {
      candidateMap.set(id, { item: item || null, source });
    } else if (!candidateMap.get(id).item && item) {
      candidateMap.get(id).item = item;
    }
  };

  try {
    // 0. 手动粘贴的动态链接
    if (manualUrls.length) {
      for (const raw of manualUrls) {
        const ids = extractDynamicIdsFromText(raw);
        for (const id of ids) addCandidate(id, null, '手动导入');
        if (/^\d{15,22}$/.test(raw.trim())) addCandidate(raw.trim(), null, '手动导入');
      }
    }

    // 0.5 优先扫描重点监控的官方/指定 UP 主空间动态（确保明日方舟/终末地等官方动态最先被核验，不被截断）
    const allMonitorUids = [...new Set([...(config.priorityUids || []), ...(config.sources.monitorUids || [])])];
    for (const uid of allMonitorUids) {
      if (isStopped()) break;
      onProgress(`正在优先扫描重点监控 UP 主 (${uid}) 动态...`);
      try {
        const res = await biliClient.getSpaceDynamics(uid);
        if (res?.code && res.code !== 0) {
          appendLog('warn', `监控UP主 ${uid} 接口返回异常: code=${res.code} ${res.message || ''}`);
        }
        const items = res?.data?.items || [];
        stats.uidsScanned += 1;
        for (const dyn of items) {
          const norm = normalizeDynamicNode(dyn);
          if (norm?.id_str) {
            addCandidate(norm.id_str, norm, `重点UP:${uid}`);
          }
        }
        await sleep(900, isStopped);
      } catch (err) {
        if (err instanceof RiskControlError || err instanceof AuthError) throw err;
        appendLog('warn', `监控UP主 ${uid} 扫描失败: ${err.message}`);
      }
    }

    // 1. 每日抽奖合集专栏检索（最高效渠道）
    const articleKeywords = config.sources.articleKeywords || [];
    const seenCvids = new Set();
    const fiveDaysAgo = Math.floor(Date.now() / 1000) - 5 * 86400;

    for (const kw of articleKeywords) {
      if (isStopped()) break;
      onProgress(`正在检索抽奖合集专栏: "${kw}"...`);
      try {
        const res = await biliClient.searchArticles(kw, 1);
        if (res?.code && res.code !== 0) {
          appendLog('warn', `专栏检索 "${kw}" 接口返回异常: code=${res.code} ${res.message || ''}`);
        }
        const list = res?.data?.result || [];
        let fetchedForKw = 0;
        for (const art of list) {
          if (isStopped()) break;
          if (fetchedForKw >= (config.sources.articleMaxPerKeyword || 4)) break;
          if (!art.id || seenCvids.has(art.id)) continue;
          if (art.pub_time && art.pub_time < fiveDaysAgo) continue;
          seenCvids.add(art.id);
          fetchedForKw += 1;
          stats.articlesScanned += 1;
          try {
            const html = await biliClient.getArticleHtml(art.id);
            const dynIds = extractDynamicIdsFromText(html);
            for (const id of dynIds) {
              addCandidate(id, null, `专栏:${kw}`);
            }
            await sleep(600, isStopped);
          } catch (err) {
            if (err instanceof RiskControlError || err instanceof AuthError) throw err;
          }
        }
        await sleep(800, isStopped);
      } catch (err) {
        if (err instanceof RiskControlError || err instanceof AuthError) throw err;
        appendLog('warn', `专栏检索 "${kw}" 失败: ${err.message}`);
      }
    }

    // 2. 抽奖话题广场扫描
    for (const topicId of config.sources.topicIds || []) {
      if (isStopped()) break;
      onProgress(`正在扫描抽奖话题 #${topicId}...`);
      try {
        const res = await biliClient.getTopicCards(topicId);
        if (res?.code && res.code !== 0) {
          appendLog('warn', `话题 #${topicId} 接口返回异常: code=${res.code} ${res.message || ''}`);
        }
        const items = res?.data?.topic_card_list?.items || res?.data?.items || [];
        stats.topicsScanned += 1;
        for (const entry of items) {
          const dyn = entry.dynamic_card_item || entry;
          const norm = normalizeDynamicNode(dyn);
          if (norm?.id_str) {
            addCandidate(norm.id_str, norm, `话题:${topicId}`);
          }
        }
        await sleep(800, isStopped);
      } catch (err) {
        if (err instanceof RiskControlError || err instanceof AuthError) throw err;
        appendLog('warn', `话题 #${topicId} 扫描失败: ${err.message}`);
      }
    }

    // 3. 当前账号已关注动态流
    if (!isStopped() && config.sources.scanFollowingFeed && biliClient.getCsrf()) {
      onProgress('正在扫描已关注 UP 主最新动态...');
      try {
        const res = await biliClient.getFollowingDynamics();
        if (res?.code && res.code !== 0) {
          appendLog('warn', `关注动态流接口返回异常: code=${res.code} ${res.message || ''}`);
        }
        const items = res?.data?.items || [];
        stats.followingScanned = items.length;
        for (const dyn of items) {
          const norm = normalizeDynamicNode(dyn);
          if (norm?.id_str) {
            addCandidate(norm.id_str, norm, '关注动态');
          }
        }
      } catch (err) {
        if (err instanceof RiskControlError || err instanceof AuthError) throw err;
        appendLog('warn', `关注动态流扫描失败: ${err.message}`);
      }
    }

    stats.rawCandidates = candidateMap.size;
    if (isStopped()) {
      stats.stopped = true;
      appendLog('info', `扫描已停止：已收集 ${candidateMap.size} 条候选，未开始核验，保留原有发现列表`, stats);
      onProgress('已停止扫描');
      return { items: [], stats };
    }
    onProgress(`共收集到 ${candidateMap.size} 条候选动态，开始逐条官方核验...`);

    // 5. 逐条官方核验（带温和节流，防触发风控）
    const verifiedMap = new Map();
    let idx = 0;
    const maxToVerify = options.maxVerify || 120;

    for (const [dynId, { item, source }] of candidateMap.entries()) {
      if (isStopped()) break;
      if (idx >= maxToVerify) break;
      idx += 1;
      if (idx % 10 === 0) {
        onProgress(`核验进度: ${idx}/${Math.min(candidateMap.size, maxToVerify)}...`);
      }
      const list = await verifyDynamicCandidate(dynId, item, source, config, history, onProgress, isStopped);
      for (const raffle of list) {
        if (!verifiedMap.has(raffle.uniqueKey)) {
          verifiedMap.set(raffle.uniqueKey, raffle);
        }
      }
      await sleep(350, isStopped);
    }

    const wasStopped = isStopped();
    stats.stopped = wasStopped;
    if (wasStopped && verifiedMap.size === 0) {
      appendLog('info', '扫描已停止：尚未核验出有效抽奖，保留原有发现列表', stats);
      onProgress('已停止扫描');
      return { items: [], stats };
    }

    const items = [...verifiedMap.values()].sort((a, b) => {
      if (a.alreadyParticipated !== b.alreadyParticipated) {
        return a.alreadyParticipated ? 1 : -1;
      }
      if (Boolean(a.isPriority) !== Boolean(b.isPriority)) {
        return a.isPriority ? -1 : 1;
      }
      const rank = { reserve: 0, official: 1, keyword: 2 };
      if (rank[a.kind] !== rank[b.kind]) {
        return rank[a.kind] - rank[b.kind];
      }
      const ta = a.lotteryTime > 0 ? a.lotteryTime : Infinity;
      const tb = b.lotteryTime > 0 ? b.lotteryTime : Infinity;
      return ta - tb;
    });

    stats.verifiedCount = items.length;
    saveDiscovered(items);
    appendLog(
      'info',
      wasStopped
        ? `扫描已停止：已保存部分结果，扫描 ${stats.rawCandidates} 条候选，核验有效抽奖 ${items.length} 个`
        : `发现完成：扫描 ${stats.rawCandidates} 条候选，核验有效抽奖 ${items.length} 个`,
      stats
    );
    return { items, stats };
  } catch (err) {
    if (err instanceof RiskControlError) {
      stats.riskStopped = true;
      appendLog('error', `扫描触发风控已自动暂停: ${err.message}`);
      throw err;
    }
    throw err;
  }
}
