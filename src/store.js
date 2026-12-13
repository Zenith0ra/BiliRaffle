import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');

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
  priorityUids: [
    '161775300',        // 明日方舟（官方账号）
    '1265652806',       // 明日方舟终末地（官方账号）
    '3546978883472274', // 明日方舟终末地山团团（终末地官方衍生品组）
    '3546864272017883', // 朝陇山播报站（明日方舟官方周边组）
    '598504181',        // 鹰角网络（官方账号）
    '630840991'         // 森空岛（官方社区账号）
  ],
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
    monitorUids: [
      '161775300',        // 明日方舟
      '1265652806',       // 明日方舟终末地
      '3546978883472274', // 明日方舟终末地山团团
      '3546864272017883', // 朝陇山播报站
      '598504181',        // 鹰角网络
      '630840991'         // 森空岛
    ],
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

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function readJson(filename, fallback) {
  ensureDataDir();
  const filePath = path.join(DATA_DIR, filename);
  if (!fs.existsSync(filePath)) return structuredClone(fallback);
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return structuredClone(fallback);
  }
}

function writeJson(filename, data) {
  ensureDataDir();
  const filePath = path.join(DATA_DIR, filename);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

export function getConfig() {
  const saved = readJson('config.json', {});
  return {
    ...DEFAULT_CONFIG,
    ...saved,
    sources: { ...DEFAULT_CONFIG.sources, ...(saved.sources || {}) },
    schedule: { ...DEFAULT_CONFIG.schedule, ...(saved.schedule || {}) },
    webhook: { ...DEFAULT_CONFIG.webhook, ...(saved.webhook || {}) }
  };
}

export function saveConfig(partial) {
  const current = getConfig();
  const merged = {
    ...current,
    ...partial,
    sources: { ...current.sources, ...(partial.sources || {}) },
    schedule: { ...current.schedule, ...(partial.schedule || {}) },
    webhook: { ...current.webhook, ...(partial.webhook || {}) }
  };
  writeJson('config.json', merged);
  return merged;
}

export function getAuth() {
  return readJson('auth.json', {
    cookies: {},
    user: null,
    updatedAt: null
  });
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
  return readJson('history.json', {
    // key: dynId or `reserve_${sid}`
    participated: {},
    // daily counters: { 'YYYY-MM-DD': { dynamic: 0, reserve: 0 } }
    dailyStats: {},
    // detected wins
    wins: []
  });
}

export function saveHistory(history) {
  writeJson('history.json', history);
}

export function getTodayKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getTodayStats(history = getHistory()) {
  const key = getTodayKey();
  return history.dailyStats[key] || { dynamic: 0, reserve: 0 };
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
  saveHistory(history);
  return history;
}

export function getDiscovered() {
  return readJson('discovered.json', {
    updatedAt: null,
    items: []
  });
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
  const logs = readJson('logs.json', []);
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
  return logs.slice(0, limit);
}
