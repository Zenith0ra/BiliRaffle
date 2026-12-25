import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = process.env.BILIRAFFLE_DATA_DIR
  ? path.resolve(process.env.BILIRAFFLE_DATA_DIR)
  : path.join(ROOT_DIR, 'data');

export const DEFAULT_OFFICIAL_UIDS = [
  '161775300',        // 明日方舟（官方账号）
  '1265652806',       // 明日方舟终末地（官方账号）
  '3546978883472274', // 明日方舟终末地山团团（终末地官方衍生品组）
  '3546864272017883', // 朝陇山播报站（明日方舟官方周边组）
  '598504181',        // 鹰角网络（官方账号）
  '630840991'         // 森空岛（官方社区账号）
];

export const DEFAULT_CONFIG = {
  // 每日参与上限（防风控核心参数）
  dailyMaxDynamic: 35,
  dailyMaxReserve: 80,
  // 每次操作之间的随机延时（毫秒）
  minDelayMs: 6000,
  maxDelayMs: 14000,
  // 仅参与官方核验通过的抽奖（互动抽奖 + 预约抽奖）；关闭则同时参与普通关键词抽奖
  officialOnly: true,
  // 是否参与直播/视频预约抽奖（推荐开启：不发动态、零污染、风控极低）
  enableReserve: true,
  // 是否自动点赞
  enableLike: true,
  // 关注UP主后自动移动到指定关注分组，便于后期清理
  followTagName: '抽奖自动关注',
  // 开奖时间超过多少天的抽奖先跳过（防止等太久）
  maxLotteryDaysAhead: 45,
  // 黑名单关键词（动态内容或奖品包含这些词将自动跳过）
  blockKeywords: [
    '代练', '陪玩', '优惠券', '满减', '抵扣券', '试玩', '体验卡',
    '互关', '互粉', '私信领', '加群领', '进群领', '测试抽奖', '无效'
  ],
  // 屏蔽的 UP 主 UID 列表
  blockUids: [],
  // 重点优先关注的官方/相关 UID（默认内置明日方舟 & 明日方舟：终末地官方矩阵，永远优先扫描、优先参与、清理时不取关）
  priorityUids: [...DEFAULT_OFFICIAL_UIDS],
  // 重点优先关键词（标题、正文、奖品或UP主名命中即置顶优先参与）
  priorityKeywords: [
    '明日方舟', '终末地', '鹰角', '朝陇山', '山团团',
    '森空岛', '罗德岛', '塞壬唱片', '泰拉记事社', 'Arknights', 'Endfield'
  ],
  // 发现渠道配置
  sources: {
    // 1. 每日抽奖合集专栏检索关键词（优先检索明日方舟/终末地相关）
    articleKeywords: [
      '明日方舟 互动抽奖',
      '终末地 互动抽奖',
      '每日互动抽奖',
      '互动抽奖合集',
      'B站每日抽奖',
      '预约抽奖合集'
    ],
    articleMaxPerKeyword: 4,
    // 2. 抽奖话题关键词/话题ID
    topicIds: [
      3230836, // 互动抽奖
      1133391, // 抽奖
      131687   // 福利抽奖
    ],
    // 3. 监控的官方/抽奖播报UP主 UID 列表（默认监控明日方舟 & 终末地官方全矩阵，用户可自由增删）
    monitorUids: [...DEFAULT_OFFICIAL_UIDS],
    // 4. 是否扫描当前账号“已关注”动态流
    scanFollowingFeed: true
  },
  // 随机转发文案池（贴近真人日常习惯："(留空)" 会直接纯转发不附带文案）
  repostTexts: [
    '(留空)',
    '(留空)',
    '(留空)',
    '蹲一个',
    '冲了',
    '试试手气',
    '万一呢',
    '先转了',
    '来碰碰运气',
    '顺手转一下',
    '这个不错，蹲蹲',
    '路过蹭点欧气',
    '来了来了',
    '支持一手',
    '盲猜分母但还是转了',
    '看看今天手气怎么样',
    '刚好刷到，转一个',
    '许个愿吧',
    '借点好运',
    '转了转了'
  ],
  // 随机评论话术池（仅在官方要求评论或普通评论抽奖时使用）
  commentTexts: [
    '蹲一个',
    '试试手气',
    '支持一手！',
    '来碰碰运气',
    '刚好刷到，参与一下',
    '希望这次能中',
    '来了来了',
    '这个挺不错的，蹲蹲',
    '路过蹭点欧气',
    '先占个座'
  ],
  // 定时任务配置（本地服务常驻时生效）
  schedule: {
    enabled: false,
    // 每天几点几分自动执行一键发现+参与（24小时制 HH:mm）
    dailyTime: '10:30',
    // 自动检查中奖通知
    autoCheckWins: true
  },
  // 推送通知 Webhook（可选：支持 Server酱、企业微信、钉钉、飞书、Bark、自定义JSON）
  webhook: {
    enabled: false,
    type: 'custom', // 'serverchan' | 'wecom' | 'dingtalk' | 'feishu' | 'bark' | 'custom'
    url: ''
  }
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function toStringArray(value, fallback, { maxItems = 200, allowEmpty = true } = {}) {
  if (!Array.isArray(value)) return structuredClone(fallback);
  const result = [];
  const seen = new Set();
  for (const entry of value) {
    if (typeof entry !== 'string' && typeof entry !== 'number') continue;
    const text = String(entry).trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
    if (result.length >= maxItems) break;
  }
  if (result.length === 0 && !allowEmpty) return structuredClone(fallback);
  return result;
}

function toPositiveIntArray(value, fallback, maxItems = 50) {
  if (!Array.isArray(value)) return structuredClone(fallback);
  const result = [];
  const seen = new Set();
  for (const entry of value) {
    const num = Number(entry);
    if (!Number.isInteger(num) || num <= 0 || seen.has(num)) continue;
    seen.add(num);
    result.push(num);
    if (result.length >= maxItems) break;
  }
  return result;
}

function toUidArray(value, fallback, maxItems = 500) {
  return toStringArray(value, fallback, { maxItems }).filter((s) => /^\d+$/.test(s));
}

function sanitizeWebhookUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().slice(0, 2048);
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : '';
  } catch {
    return '';
  }
}

export function sanitizeConfig(config) {
  const base = DEFAULT_CONFIG;
  const source = isPlainObject(config) ? config : {};
  const sources = isPlainObject(source.sources) ? source.sources : {};
  const schedule = isPlainObject(source.schedule) ? source.schedule : {};
  const webhook = isPlainObject(source.webhook) ? source.webhook : {};
  const minDelayMs = clampInt(source.minDelayMs, base.minDelayMs, 500, 600000);
  const maxDelayMs = Math.max(minDelayMs, clampInt(source.maxDelayMs, base.maxDelayMs, 500, 600000));
  const dailyTime = typeof schedule.dailyTime === 'string'
    && /^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.dailyTime)
    ? schedule.dailyTime
    : base.schedule.dailyTime;
  const followTagName = typeof source.followTagName === 'string'
    ? source.followTagName.trim().slice(0, 30)
    : base.followTagName;
  const webhookTypes = new Set(['serverchan', 'wecom', 'dingtalk', 'feishu', 'bark', 'custom']);

  return {
    dailyMaxDynamic: clampInt(source.dailyMaxDynamic, base.dailyMaxDynamic, 0, 10000),
    dailyMaxReserve: clampInt(source.dailyMaxReserve, base.dailyMaxReserve, 0, 10000),
    minDelayMs,
    maxDelayMs,
    officialOnly: source.officialOnly === undefined ? base.officialOnly : Boolean(source.officialOnly),
    enableReserve: source.enableReserve === undefined ? base.enableReserve : Boolean(source.enableReserve),
    enableLike: source.enableLike === undefined ? base.enableLike : Boolean(source.enableLike),
    followTagName,
    maxLotteryDaysAhead: clampInt(source.maxLotteryDaysAhead, base.maxLotteryDaysAhead, 1, 3650),
    blockKeywords: toStringArray(source.blockKeywords, base.blockKeywords, { maxItems: 500 }),
    blockUids: toUidArray(source.blockUids, base.blockUids, 1000),
    priorityUids: toUidArray(source.priorityUids, base.priorityUids, 500),
    priorityKeywords: toStringArray(source.priorityKeywords, base.priorityKeywords, { maxItems: 500 }),
    sources: {
      articleKeywords: toStringArray(sources.articleKeywords, base.sources.articleKeywords, { maxItems: 100 }),
      articleMaxPerKeyword: clampInt(sources.articleMaxPerKeyword, base.sources.articleMaxPerKeyword, 1, 20),
      topicIds: toPositiveIntArray(sources.topicIds, base.sources.topicIds, 50),
      monitorUids: toUidArray(sources.monitorUids, base.sources.monitorUids, 1000),
      scanFollowingFeed: sources.scanFollowingFeed === undefined
        ? base.sources.scanFollowingFeed
        : Boolean(sources.scanFollowingFeed)
    },
    repostTexts: toStringArray(source.repostTexts, base.repostTexts, { maxItems: 200, allowEmpty: false }),
    commentTexts: toStringArray(source.commentTexts, base.commentTexts, { maxItems: 200, allowEmpty: false }),
    schedule: {
      enabled: schedule.enabled === undefined ? base.schedule.enabled : Boolean(schedule.enabled),
      dailyTime,
      autoCheckWins: schedule.autoCheckWins === undefined
        ? base.schedule.autoCheckWins
        : Boolean(schedule.autoCheckWins)
    },
    webhook: {
      enabled: webhook.enabled === undefined ? base.webhook.enabled : Boolean(webhook.enabled),
      type: webhookTypes.has(webhook.type) ? webhook.type : base.webhook.type,
      url: sanitizeWebhookUrl(webhook.url)
    }
  };
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function backupCorruptFile(filePath) {
  try {
    const backupPath = `${filePath}.corrupt-${Date.now()}`;
    try {
      // Rename moves the corrupt file aside ONCE so repeated polls don't flood disk
      fs.renameSync(filePath, backupPath);
    } catch {
      fs.copyFileSync(filePath, backupPath);
      fs.unlinkSync(filePath);
    }
    return backupPath;
  } catch {
    return null;
  }
}

function readJson(filename, fallback) {
  ensureDataDir();
  const filePath = path.join(DATA_DIR, filename);
  if (!fs.existsSync(filePath)) return structuredClone(fallback);
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch (err) {
    const backupPath = backupCorruptFile(filePath);
    console.error(`[store] 读取 ${filename} 失败，已回退默认值${backupPath ? `（损坏文件备份至 ${path.basename(backupPath)}）` : ''}: ${err.message}`);
    return structuredClone(fallback);
  }
}

function writeJson(filename, data) {
  ensureDataDir();
  const filePath = path.join(DATA_DIR, filename);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 4) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 清理临时文件失败不掩盖原始错误
    }
    throw err;
  }
}

export function getConfig() {
  const saved = readJson('config.json', {});
  const savedObject = isPlainObject(saved) ? saved : {};
  return sanitizeConfig({
    ...savedObject,
    sources: { ...(isPlainObject(savedObject.sources) ? savedObject.sources : {}) },
    schedule: { ...(isPlainObject(savedObject.schedule) ? savedObject.schedule : {}) },
    webhook: { ...(isPlainObject(savedObject.webhook) ? savedObject.webhook : {}) }
  });
}

export function saveConfig(partial) {
  const current = getConfig();
  const patch = isPlainObject(partial) ? partial : {};
  const patchSources = isPlainObject(patch.sources) ? patch.sources : {};
  const patchSchedule = isPlainObject(patch.schedule) ? patch.schedule : {};
  const patchWebhook = isPlainObject(patch.webhook) ? patch.webhook : {};
  const merged = {
    ...current,
    ...patch,
    sources: { ...current.sources, ...patchSources },
    schedule: { ...current.schedule, ...patchSchedule },
    webhook: { ...current.webhook, ...patchWebhook }
  };
  const sanitized = sanitizeConfig(merged);
  writeJson('config.json', sanitized);
  return sanitized;
}

export function getAuth() {
  const fallback = {
    cookies: {},
    user: null,
    updatedAt: null
  };
  const auth = readJson('auth.json', fallback);
  if (!isPlainObject(auth)) return fallback;
  return {
    ...auth,
    cookies: isPlainObject(auth.cookies) ? auth.cookies : {},
    user: isPlainObject(auth.user) ? auth.user : null,
    updatedAt: auth.updatedAt || null
  };
}

export function saveAuth(auth) {
  writeJson('auth.json', {
    ...auth,
    updatedAt: new Date().toISOString()
  });
}

export function clearAuth() {
  writeJson('auth.json', { cookies: {}, user: null, updatedAt: null });
}

export function getHistory() {
  const fallback = {
    // key: dynId or `reserve_${sid}`
    participated: {},
    // daily counters: { 'YYYY-MM-DD': { dynamic: 0, reserve: 0 } }
    dailyStats: {},
    // detected wins
    wins: []
  };
  const history = readJson('history.json', fallback);
  if (!isPlainObject(history)) return fallback;

  const participated = {};
  if (isPlainObject(history.participated)) {
    for (const [key, raw] of Object.entries(history.participated)) {
      if (!isPlainObject(raw)) continue;
      participated[key] = {
        ...raw,
        uniqueKey: raw.uniqueKey || key,
        repostDynId: raw.repostDynId || '',
        followed: Boolean(raw.followed),
        followedByTool: Boolean(raw.followedByTool),
        liked: Boolean(raw.liked),
        commented: Boolean(raw.commented),
        reserved: Boolean(raw.reserved),
        cleaned: Boolean(raw.cleaned),
        winChecked: Boolean(raw.winChecked),
        won: Boolean(raw.won)
      };
    }
  }

  const dailyStats = {};
  if (isPlainObject(history.dailyStats)) {
    for (const [key, raw] of Object.entries(history.dailyStats)) {
      if (!isPlainObject(raw)) continue;
      dailyStats[key] = {
        dynamic: Number.isFinite(Number(raw.dynamic)) ? Number(raw.dynamic) : 0,
        reserve: Number.isFinite(Number(raw.reserve)) ? Number(raw.reserve) : 0
      };
    }
  }

  return {
    ...history,
    participated,
    dailyStats,
    wins: Array.isArray(history.wins) ? history.wins.filter(isPlainObject) : []
  };
}

export function saveHistory(history) {
  writeJson('history.json', history);
}

export function toDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getTodayKey() {
  return toDateKey(new Date());
}

export function getTodayStats(history = getHistory()) {
  const key = getTodayKey();
  const stats = history?.dailyStats?.[key];
  return {
    dynamic: Number.isFinite(Number(stats?.dynamic)) ? Number(stats.dynamic) : 0,
    reserve: Number.isFinite(Number(stats?.reserve)) ? Number(stats.reserve) : 0
  };
}

export function recordParticipation(item, result) {
  const history = getHistory();
  const key = item.uniqueKey;
  history.participated[key] = {
    uniqueKey: key,
    dynId: item.dynId || '',
    reserveSid: item.reserveSid || '',
    kind: item.kind, // 'official' | 'reserve' | 'keyword'
    title: item.title,
    prizes: item.prizes || [],
    upUid: item.upUid,
    upName: item.upName,
    lotteryTime: item.lotteryTime || 0,
    url: item.url,
    repostDynId: result.repostDynId || '',
    followed: Boolean(result.followed),
    followedByTool: Boolean(result.followedByTool),
    liked: Boolean(result.liked),
    commented: Boolean(result.commented),
    reserved: Boolean(result.reserved),
    cleaned: false,
    winChecked: false,
    won: false,
    participatedAt: new Date().toISOString()
  };

  const today = getTodayKey();
  if (!history.dailyStats[today]) {
    history.dailyStats[today] = { dynamic: 0, reserve: 0 };
  }
  if (item.kind === 'reserve') {
    history.dailyStats[today].reserve += 1;
  } else {
    history.dailyStats[today].dynamic += 1;
  }
  // Prune dailyStats entries older than 90 days
  const cutoff = toDateKey(new Date(Date.now() - 90 * 86400 * 1000));
  for (const key of Object.keys(history.dailyStats)) {
    if (key < cutoff) delete history.dailyStats[key];
  }
  saveHistory(history);
  return history;
}

export function getDiscovered() {
  const fallback = {
    updatedAt: null,
    items: []
  };
  const discovered = readJson('discovered.json', fallback);
  if (!isPlainObject(discovered)) return fallback;
  return {
    ...discovered,
    updatedAt: discovered.updatedAt || null,
    items: Array.isArray(discovered.items)
      ? discovered.items.filter(isPlainObject).map((item) => ({
          ...item,
          alreadyParticipated: Boolean(item.alreadyParticipated)
        }))
      : []
  };
}

export function saveDiscovered(items) {
  const payload = {
    updatedAt: new Date().toISOString(),
    items
  };
  writeJson('discovered.json', payload);
  return payload;
}

export function appendLog(level, message, meta = null) {
  let logs = readJson('logs.json', []);
  if (!Array.isArray(logs)) logs = [];
  logs.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    time: new Date().toISOString(),
    level,
    message,
    meta
  });
  if (logs.length > 300) {
    logs.length = 300;
  }
  writeJson('logs.json', logs);
  return logs[0];
}

export function getLogs(limit = 100) {
  const logs = readJson('logs.json', []);
  return Array.isArray(logs) ? logs.slice(0, limit) : [];
}

export function getSchedulerState() {
  const state = readJson('scheduler.json', { lastRunDate: null });
  return {
    lastRunDate: isPlainObject(state) && typeof state.lastRunDate === 'string' ? state.lastRunDate : null
  };
}

export function saveSchedulerState(state) {
  writeJson('scheduler.json', {
    lastRunDate: state?.lastRunDate || null
  });
}
