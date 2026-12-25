import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';

import { biliClient, AuthError, RiskControlError } from './bili-api.js';
import {
  getConfig,
  saveConfig,
  getAuth,
  clearAuth,
  getHistory,
  getTodayStats,
  getDiscovered,
  getLogs,
  appendLog
} from './store.js';
import { discoverAllRaffles } from './discovery.js';
import { participateBatch, checkWinnings, cleanExpired } from './runner.js';
import { sendWebhook } from './notify.js';
import { DailyScheduler } from './scheduler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const parsedPort = Number(process.env.PORT || 3789);
const PORT = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536 ? parsedPort : 3789;
const MAX_BODY_BYTES = 1024 * 1024;
const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost']);
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};
const HTML_CSP = [
  "default-src 'self'",
  "img-src 'self' data: https:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'"
].join('; ');

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

// 当前后台任务状态
const taskState = {
  running: false,
  phase: 'idle', // idle | scanning | running | checking | cleaning
  message: '就绪',
  stopRequested: false,
  startedAt: null,
  lastResult: null
};

function setTask(phase, message) {
  taskState.phase = phase;
  taskState.message = message;
}

function beginTask(phase, message) {
  taskState.running = true;
  taskState.stopRequested = false;
  taskState.startedAt = new Date().toISOString();
  taskState.lastResult = null;
  setTask(phase, message);
}

function endTask() {
  taskState.running = false;
  taskState.stopRequested = false;
}

async function runOneClickFlow(manualUrls = []) {
  if (taskState.running) {
    const err = new Error('当前已有任务正在运行，请等待完成或先点击停止');
    err.code = 'TASK_BUSY';
    throw err;
  }
  beginTask('scanning', '检查登录态并准备扫描...');

  try {
    const user = await biliClient.getNavInfo();
    if (!user) {
      const authErr = new AuthError('未登录或登录态已失效，请重新扫码登录');
      await sendWebhook('⚠️ BiliRaffle 登录失效提醒', authErr.message);
      throw authErr;
    }
    setTask('scanning', '开始全渠道扫描 B 站抽奖动态与预约...');
    const { items, stats } = await discoverAllRaffles({
      manualUrls,
      onProgress: (msg) => setTask('scanning', msg),
      shouldStop: () => taskState.stopRequested
    });

    if (taskState.stopRequested) {
      taskState.lastResult = { stats, stopped: true };
      setTask('idle', '任务已停止');
      return taskState.lastResult;
    }

    const pending = items.filter((i) => !i.alreadyParticipated);
    setTask('running', `扫描完成（共 ${items.length} 个有效抽奖，待参与 ${pending.length} 个），开始自动参与...`);
    const summary = await participateBatch(pending, {
      onProgress: (msg) => setTask('running', msg),
      shouldStop: () => taskState.stopRequested
    });

    const config = getConfig();
    let winResult = null;
    if (config.schedule?.autoCheckWins && !taskState.stopRequested) {
      setTask('checking', '正在自动检查中奖通知...');
      try {
        winResult = await checkWinnings({
          onProgress: (msg) => setTask('checking', msg),
          shouldStop: () => taskState.stopRequested
        });
      } catch (err) {
        appendLog('warn', `自动中奖检测失败: ${err.message}`);
        winResult = { error: err.message };
      }
    }

    const stopped = taskState.stopRequested || Boolean(winResult?.stopped);
    taskState.lastResult = { stats, summary, winResult, stopped };
    await sendWebhook(
      'BiliRaffle 每日执行报告',
      `扫描有效抽奖: ${items.length}\n本次成功参与: ${summary.succeeded}\n跳过: ${summary.skipped}\n失败: ${summary.failed}${summary.stoppedReason ? `\n备注: ${summary.stoppedReason}` : ''}`
    );
    setTask(
      'idle',
      stopped
        ? `已停止：成功参与 ${summary.succeeded} 个，跳过 ${summary.skipped}，失败 ${summary.failed}`
        : `完成：成功参与 ${summary.succeeded} 个，跳过 ${summary.skipped}，失败 ${summary.failed}${summary.stoppedReason ? `（${summary.stoppedReason}）` : ''}`
    );
    return taskState.lastResult;
  } catch (err) {
    taskState.lastResult = { error: err.message };
    setTask('idle', `任务中止：${err.message}`);
    throw err;
  } finally {
    endTask();
  }
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded) return;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  });
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    total += chunk.length;
    if (tooLarge) continue;
    if (total > MAX_BODY_BYTES) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(chunk);
  }
  if (tooLarge) {
    throw new HttpError(413, '请求体过大');
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, '请求体不是有效的 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }
  return parsed;
}

function normalizeManualUrls(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(
    value
      .filter((v) => typeof v === 'string')
      .map((v) => v.trim().slice(0, 2048))
      .filter(Boolean)
  )].slice(0, 50);
}

function readSelectedKeys(body) {
  if (!Object.prototype.hasOwnProperty.call(body, 'uniqueKeys') || body.uniqueKeys === undefined || body.uniqueKeys === null) {
    return null;
  }
  if (!Array.isArray(body.uniqueKeys)) {
    throw new HttpError(400, 'uniqueKeys 必须是数组');
  }
  const keys = new Set(
    body.uniqueKeys
      .filter((v) => typeof v === 'string')
      .map((v) => v.trim())
      .filter(Boolean)
      .slice(0, 5000)
  );
  if (keys.size === 0) {
    throw new HttpError(400, '请至少选择一个要参与的抽奖');
  }
  return keys;
}

function isAllowedHost(req) {
  const host = String(req.headers.host || '');
  if (!host) return false;
  try {
    const parsed = new URL(`http://${host}`);
    return ALLOWED_HOSTNAMES.has(parsed.hostname);
  } catch {
    return false;
  }
}

function isSameOrigin(req) {
  const sfs = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (sfs === 'cross-site') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originUrl = new URL(origin);
    const hostUrl = new URL(`http://${req.headers.host || ''}`);
    return originUrl.protocol === 'http:'
      && ALLOWED_HOSTNAMES.has(originUrl.hostname)
      && originUrl.host === hostUrl.host;
  } catch {
    return false;
  }
}

function errorStatus(err) {
  if (err?.statusCode) return err.statusCode;
  if (err instanceof AuthError) return 401;
  if (err instanceof RiskControlError) return 429;
  return 500;
}

async function handleApi(req, res, urlObj) {
  const { pathname } = urlObj;
  const method = req.method;

  try {
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, app: 'BiliRaffle' });
    }

    if (method === 'GET' && pathname === '/api/state') {
      const auth = getAuth();
      const history = getHistory();
      const discovered = getDiscovered();
      const config = getConfig();
      const todayStats = getTodayStats(history);
      return sendJson(res, 200, {
        ok: true,
        user: auth.user,
        hasCookie: Boolean(auth.cookies?.SESSDATA && auth.cookies?.bili_jct),
        todayStats,
        totalParticipated: Object.keys(history.participated).length,
        totalWins: history.wins.length,
        discoveredCount: discovered.items.length,
        discoveredUpdatedAt: discovered.updatedAt,
        task: taskState,
        config
      });
    }

    if (method === 'POST' && pathname === '/api/auth/qr/generate') {
      const qr = await biliClient.generateQrCode();
      const svg = await QRCode.toString(qr.url, { type: 'svg', margin: 2, width: 220 });
      return sendJson(res, 200, { ok: true, qrcodeKey: qr.qrcodeKey, url: qr.url, svg });
    }

    if (method === 'GET' && pathname === '/api/auth/qr/poll') {
      const key = (urlObj.searchParams.get('key') || '').trim();
      if (!key || key.length > 256) {
        return sendJson(res, 400, { ok: false, error: '缺少有效的二维码 key' });
      }
      const result = await biliClient.pollQrCode(key);
      if (result.status === 'confirmed') {
        appendLog('info', `扫码登录成功: ${result.user?.uname || '未知用户'} (UID: ${result.user?.mid || '未知'})`);
      }
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (method === 'POST' && pathname === '/api/auth/cookie') {
      const body = await readBody(req);
      const cookie = typeof body.cookie === 'string' ? body.cookie.trim() : '';
      if (!cookie) {
        return sendJson(res, 400, { ok: false, error: '请粘贴包含 SESSDATA 和 bili_jct 的 Cookie' });
      }
      let user;
      try {
        user = await biliClient.setManualCookie(cookie);
      } catch (err) {
        if (/^Cookie /.test(String(err?.message || ''))) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
        throw err;
      }
      appendLog('info', `手动 Cookie 登录成功: ${user.uname} (UID: ${user.mid})`);
      return sendJson(res, 200, { ok: true, user });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      clearAuth();
      appendLog('info', '已退出登录并清除本地 Cookie');
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'GET' && pathname === '/api/discovered') {
      return sendJson(res, 200, { ok: true, ...getDiscovered() });
    }

    if (method === 'GET' && pathname === '/api/history') {
      const history = getHistory();
      const list = Object.values(history.participated).sort(
        (a, b) => new Date(b.participatedAt) - new Date(a.participatedAt)
      );
      return sendJson(res, 200, { ok: true, items: list, wins: history.wins });
    }

    if (method === 'GET' && pathname === '/api/logs') {
      return sendJson(res, 200, { ok: true, logs: getLogs(150) });
    }

    if (method === 'POST' && pathname === '/api/config') {
      const body = await readBody(req);
      const updated = saveConfig(body);
      appendLog('info', '已更新系统配置');
      return sendJson(res, 200, { ok: true, config: updated });
    }

    if (method === 'POST' && pathname === '/api/task/scan') {
      const body = await readBody(req);
      if (taskState.running) {
        return sendJson(res, 409, { ok: false, error: '已有任务在运行中' });
      }
      const manualUrls = normalizeManualUrls(body.manualUrls);
      beginTask('scanning', '开始扫描 B 站抽奖...');

      discoverAllRaffles({
        manualUrls,
        onProgress: (msg) => setTask('scanning', msg),
        shouldStop: () => taskState.stopRequested
      })
        .then((resData) => {
          taskState.lastResult = resData;
          const stopped = Boolean(resData.stats?.stopped) || taskState.stopRequested;
          const count = stopped ? getDiscovered().items.length : resData.items.length;
          setTask('idle', stopped ? `扫描已停止：保留 ${count} 个有效抽奖` : `扫描完成：发现 ${resData.items.length} 个有效抽奖`);
        })
        .catch((err) => {
          appendLog('error', `扫描异常: ${err.message}`);
          taskState.lastResult = { error: err.message };
          setTask('idle', `扫描失败：${err.message}`);
        })
        .finally(() => {
          endTask();
        });

      return sendJson(res, 200, { ok: true, started: true });
    }

    if (method === 'POST' && pathname === '/api/task/participate') {
      const body = await readBody(req);
      if (taskState.running) {
        return sendJson(res, 409, { ok: false, error: '已有任务在运行中' });
      }
      const keys = readSelectedKeys(body);
      const discovered = getDiscovered().items || [];
      const targets = discovered.filter(
        (item) => !item.alreadyParticipated && (!keys || keys.has(item.uniqueKey))
      );
      if (!targets.length) {
        return sendJson(res, 400, {
          ok: false,
          error: keys
            ? '所选抽奖均不可参与或已经参与过了，请重新扫描后再试'
            : '没有可参与的未参与抽奖，请先点击“扫描发现”'
        });
      }

      beginTask('running', `准备参与 ${targets.length} 个抽奖...`);

      participateBatch(targets, {
        onProgress: (msg) => setTask('running', msg),
        shouldStop: () => taskState.stopRequested
      })
        .then((summary) => {
          taskState.lastResult = summary;
          setTask(
            'idle',
            `完成：成功参与 ${summary.succeeded} 个，跳过 ${summary.skipped}，失败 ${summary.failed}${summary.stoppedReason ? `（${summary.stoppedReason}）` : ''}`
          );
        })
        .catch((err) => {
          appendLog('error', `参与任务异常: ${err.message}`);
          taskState.lastResult = { error: err.message };
          setTask('idle', `参与失败：${err.message}`);
        })
        .finally(() => {
          endTask();
        });

      return sendJson(res, 200, { ok: true, started: true, count: targets.length });
    }

    if (method === 'POST' && pathname === '/api/task/oneclick') {
      const body = await readBody(req);
      if (taskState.running) {
        return sendJson(res, 409, { ok: false, error: '已有任务在运行中' });
      }
      const manualUrls = normalizeManualUrls(body.manualUrls);
      runOneClickFlow(manualUrls).catch((err) => {
        appendLog('error', `一键任务异常: ${err.message}`);
      });
      return sendJson(res, 200, { ok: true, started: true });
    }

    if (method === 'POST' && pathname === '/api/task/stop') {
      if (taskState.running) {
        taskState.stopRequested = true;
        setTask(taskState.phase, '正在安全停止当前任务...');
      }
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/task/check-wins') {
      if (taskState.running) {
        return sendJson(res, 409, { ok: false, error: '已有任务在运行中' });
      }
      beginTask('checking', '正在检测中奖状态...');
      try {
        const result = await checkWinnings({
          onProgress: (msg) => setTask('checking', msg),
          shouldStop: () => taskState.stopRequested
        });
        taskState.lastResult = result;
        setTask(
          'idle',
          result.stopped
            ? `中奖检测已停止：已核验 ${result.checkedCount} 条`
            : `中奖检测完成：核验 ${result.checkedCount} 条，新中奖 ${result.newWins.length} 条`
        );
        return sendJson(res, 200, { ok: true, result });
      } catch (err) {
        taskState.lastResult = { error: err.message };
        setTask('idle', `中奖检测中止：${err.message}`);
        throw err;
      } finally {
        endTask();
      }
    }

    if (method === 'POST' && pathname === '/api/task/clean') {
      const body = await readBody(req);
      if (taskState.running) {
        return sendJson(res, 409, { ok: false, error: '已有任务在运行中' });
      }
      beginTask('cleaning', '正在清理已开奖的过期动态...');
      try {
        const result = await cleanExpired({
          unfollow: body.unfollow !== false,
          deleteRepost: body.deleteRepost !== false,
          onProgress: (msg) => setTask('cleaning', msg),
          shouldStop: () => taskState.stopRequested
        });
        taskState.lastResult = result;
        setTask(
          'idle',
          result.stopped
            ? `过期清理已停止：删除转发 ${result.deletedReposts} 条，取关 ${result.unfollowed} 人`
            : `过期清理完成：删除转发 ${result.deletedReposts} 条，取关 ${result.unfollowed} 人`
        );
        return sendJson(res, 200, { ok: true, result });
      } catch (err) {
        taskState.lastResult = { error: err.message };
        setTask('idle', `清理中止：${err.message}`);
        throw err;
      } finally {
        endTask();
      }
    }

    if (method === 'POST' && pathname === '/api/webhook/test') {
      const ok = await sendWebhook('BiliRaffle 测试通知', '恭喜！你的 Webhook 推送配置已连通。');
      return sendJson(res, 200, { ok, error: ok ? undefined : 'Webhook 未启用或推送失败' });
    }

    return sendJson(res, 404, { ok: false, error: 'API Not Found' });
  } catch (err) {
    return sendJson(res, errorStatus(err), { ok: false, error: err.message || '服务器内部错误' });
  }
}

function resolveStaticPath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  if (!relative || relative.split(/[\\/]/).some((seg) => seg.startsWith('.'))) return null;
  const filePath = path.resolve(PUBLIC_DIR, relative);
  const rel = path.relative(PUBLIC_DIR, filePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return filePath;
}

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', 'Allow': 'GET, HEAD' });
    res.end('Method Not Allowed');
    return;
  }
  const filePath = resolveStaticPath(pathname);
  const ext = filePath ? path.extname(filePath).toLowerCase() : '';
  const mime = STATIC_MIME[ext];
  let stat = null;
  if (filePath && mime) {
    try {
      stat = fs.statSync(filePath);
    } catch {
      stat = null;
    }
  }
  if (!stat || !stat.isFile()) {
    res.writeHead(404, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end('Not Found');
    return;
  }

  const headers = {
    'Content-Type': mime,
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  };
  if (ext === '.html') {
    headers['Content-Security-Policy'] = HTML_CSP;
    headers['X-Frame-Options'] = 'DENY';
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end();
  });
  stream.pipe(res);
}

export function createServer() {
  return http.createServer((req, res) => {
    try {
      if (!isAllowedHost(req)) {
        return sendJson(res, 403, { ok: false, error: '仅允许通过本机地址访问' });
      }
      if (!isSameOrigin(req)) {
        return sendJson(res, 403, { ok: false, error: '拒绝跨站请求' });
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Allow': 'GET, HEAD, POST' });
        res.end();
        return;
      }
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      if (urlObj.pathname.startsWith('/api/')) {
        handleApi(req, res, urlObj).catch((err) => {
          if (!res.headersSent) {
            sendJson(res, 500, { ok: false, error: err.message || '服务器内部错误' });
          } else {
            res.end();
          }
        });
        return;
      }
      serveStatic(req, res, urlObj.pathname);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 400, { ok: false, error: err.message || '请求无效' });
      } else {
        res.end();
      }
    }
  });
}

export function shouldOpenBrowser(argv = process.argv, env = process.env) {
  return !argv.includes('--no-open') && env.BILIRAFFLE_OPEN_BROWSER !== '0';
}

export function openBrowser(url) {
  try {
    let command;
    let args;
    if (process.platform === 'win32') {
      command = 'cmd.exe';
      args = ['/d', '/c', 'start', '', url];
    } else if (process.platform === 'darwin') {
      command = 'open';
      args = [url];
    } else {
      command = 'xdg-open';
      args = [url];
    }
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', (err) => console.error(`无法自动打开浏览器: ${err.message}`));
    child.unref();
    return true;
  } catch (err) {
    console.error(`无法自动打开浏览器: ${err.message}`);
    return false;
  }
}

async function isBiliRaffleRunning(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1500)
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.ok === true && data?.app === 'BiliRaffle';
  } catch {
    return false;
  }
}

// 只有 server 真正进入 listening 后才会打开浏览器；端口冲突时先确认是否已有本服务实例在运行。
export function startServer(options = {}) {
  const rawPort = options.port;
  const parsedPort = rawPort !== undefined && rawPort !== null && rawPort !== '' ? Number(rawPort) : NaN;
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : PORT;
  const launchBrowser = options.openBrowser !== undefined ? options.openBrowser : openBrowser;
  const shouldOpen = options.openAfterListen !== undefined ? options.openAfterListen : shouldOpenBrowser();
  const server = createServer();
  const scheduler = options.scheduler || new DailyScheduler(options.runDailyJob || (() => runOneClickFlow()));

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      server.removeListener('error', onStartError);
      server.removeListener('listening', onListening);
    };
    const onStartError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err.code !== 'EADDRINUSE') {
        reject(err);
        return;
      }
      server.on('error', () => {});
      isBiliRaffleRunning(port).then((existing) => {
        const error = new Error(existing
          ? `BiliRaffle 已在运行: http://127.0.0.1:${port}`
          : `端口 ${port} 已被其他程序占用，请关闭占用程序或设置环境变量 PORT 使用其他端口`);
        error.code = existing ? 'ALREADY_RUNNING' : 'EADDRINUSE';
        error.existing = existing;
        error.url = `http://127.0.0.1:${port}`;
        reject(error);
      });
    };
    const onListening = () => {
      if (settled) return;
      settled = true;
      cleanup();
      server.on('error', (err) => console.error(`HTTP 服务错误: ${err.message}`));
      const address = server.address();
      const actualPort = address && typeof address === 'object' ? address.port : port;
      const url = `http://127.0.0.1:${actualPort}`;
      scheduler.start();
      if (shouldOpen) {
        try {
          launchBrowser(url);
        } catch (err) {
          console.error(`无法自动打开浏览器: ${err.message}`);
        }
      }
      resolve({ server, scheduler, url });
    };
    server.once('error', onStartError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 18) {
    console.error(`需要 Node.js 18 或更高版本，当前版本: ${process.versions.node}`);
    process.exit(1);
  }
  const shouldOpen = shouldOpenBrowser();
  startServer()
    .then(({ server, scheduler, url }) => {
      console.log('');
      console.log('======================================================');
      console.log('  🎁 BiliRaffle B站自动抽奖面板已启动');
      console.log(`  👉 请在浏览器打开: ${url}`);
      console.log('======================================================');
      console.log('');

      let closing = false;
      const shutdown = () => {
        if (closing) return;
        closing = true;
        if (taskState.running) {
          taskState.stopRequested = true;
        }
        scheduler.stop();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 3000).unref();
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((err) => {
      if (err.code === 'ALREADY_RUNNING') {
        console.log(err.message);
        if (shouldOpen) {
          try {
            openBrowser(err.url);
          } catch (openErr) {
            console.error(`无法自动打开浏览器: ${openErr.message}`);
          }
        }
        process.exitCode = 0;
        return;
      }
      console.error(`启动失败: ${err.message}`);
      process.exitCode = 1;
    });
}
