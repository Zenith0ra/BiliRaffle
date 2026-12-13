import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';

import { biliClient } from './bili-api.js';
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
const PORT = Number(process.env.PORT || 3789);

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

async function runOneClickFlow(manualUrls = []) {
  if (taskState.running) {
    throw new Error('当前已有任务正在运行，请等待完成或先点击停止');
  }
  taskState.running = true;
  taskState.stopRequested = false;
  taskState.startedAt = new Date().toISOString();
  taskState.lastResult = null;

  try {
    setTask('scanning', '开始全渠道扫描 B 站抽奖动态与预约...');
    const { items, stats } = await discoverAllRaffles({
      manualUrls,
      onProgress: (msg) => setTask('scanning', msg)
    });

    if (taskState.stopRequested) {
      taskState.lastResult = { stats, stopped: true };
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
        winResult = await checkWinnings({ onProgress: (msg) => setTask('checking', msg) });
      } catch {
        // non-fatal
      }
    }

    taskState.lastResult = { stats, summary, winResult };
    await sendWebhook(
      'BiliRaffle 每日执行报告',
      `扫描有效抽奖: ${items.length}\n本次成功参与: ${summary.succeeded}\n跳过: ${summary.skipped}\n失败: ${summary.failed}${summary.stoppedReason ? `\n备注: ${summary.stoppedReason}` : ''}`
    );
    setTask(
      'idle',
      `完成：成功参与 ${summary.succeeded} 个，跳过 ${summary.skipped}，失败 ${summary.failed}${summary.stoppedReason ? `（${summary.stoppedReason}）` : ''}`
    );
    return taskState.lastResult;
  } catch (err) {
    setTask('idle', `任务中止：${err.message}`);
    throw err;
  } finally {
    taskState.running = false;
  }
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf-8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function handleApi(req, res, urlObj) {
  const { pathname } = urlObj;
  const method = req.method;

  try {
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

    if (method === 'GET' && pathname === '/api/auth/check') {
      const user = await biliClient.getNavInfo();
      return sendJson(res, 200, { ok: true, user });
    }

    if (method === 'POST' && pathname === '/api/auth/qr/generate') {
      const qr = await biliClient.generateQrCode();
      const svg = await QRCode.toString(qr.url, { type: 'svg', margin: 2, width: 220 });
      return sendJson(res, 200, { ok: true, qrcodeKey: qr.qrcodeKey, url: qr.url, svg });
    }

    if (method === 'GET' && pathname === '/api/auth/qr/poll') {
      const key = urlObj.searchParams.get('key') || '';
      const result = await biliClient.pollQrCode(key);
      if (result.status === 'confirmed') {
        appendLog('info', `扫码登录成功: ${result.user?.uname} (UID: ${result.user?.mid})`);
      }
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (method === 'POST' && pathname === '/api/auth/cookie') {
      const body = await readBody(req);
      const user = await biliClient.setManualCookie(body.cookie || '');
      if (!user) {
        return sendJson(res, 400, { ok: false, error: 'Cookie 无效或已过期，未能获取到登录信息' });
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
      if (taskState.running) {
        return sendJson(res, 409, { ok: false, error: '已有任务在运行中' });
      }
      const body = await readBody(req);
      const manualUrls = Array.isArray(body.manualUrls) ? body.manualUrls : [];
      taskState.running = true;
      taskState.stopRequested = false;
      taskState.startedAt = new Date().toISOString();
      setTask('scanning', '开始扫描 B 站抽奖...');

      discoverAllRaffles({
        manualUrls,
        onProgress: (msg) => setTask('scanning', msg)
      })
        .then((resData) => {
          taskState.lastResult = resData;
          setTask('idle', `扫描完成：发现 ${resData.items.length} 个有效抽奖`);
        })
        .catch((err) => {
          appendLog('error', `扫描异常: ${err.message}`);
          taskState.lastResult = { error: err.message };
          setTask('idle', `扫描失败：${err.message}`);
        })
        .finally(() => {
          taskState.running = false;
        });

      return sendJson(res, 200, { ok: true, started: true });
    }

    if (method === 'POST' && pathname === '/api/task/participate') {
      if (taskState.running) {
        return sendJson(res, 409, { ok: false, error: '已有任务在运行中' });
      }
      const body = await readBody(req);
      const discovered = getDiscovered().items || [];
      const keys = Array.isArray(body.uniqueKeys) && body.uniqueKeys.length
        ? new Set(body.uniqueKeys)
        : null;
      const targets = discovered.filter(
        (item) => !item.alreadyParticipated && (!keys || keys.has(item.uniqueKey))
      );
      if (!targets.length) {
        return sendJson(res, 400, { ok: false, error: '没有可参与的未参与抽奖，请先点击“扫描发现”' });
      }

      taskState.running = true;
      taskState.stopRequested = false;
      taskState.startedAt = new Date().toISOString();
      setTask('running', `准备参与 ${targets.length} 个抽奖...`);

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
          taskState.running = false;
        });

      return sendJson(res, 200, { ok: true, started: true, count: targets.length });
    }

    if (method === 'POST' && pathname === '/api/task/oneclick') {
      if (taskState.running) {
        return sendJson(res, 409, { ok: false, error: '已有任务在运行中' });
      }
      const body = await readBody(req);
      const manualUrls = Array.isArray(body.manualUrls) ? body.manualUrls : [];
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
      taskState.running = true;
      setTask('checking', '正在检测中奖状态...');
      try {
        const result = await checkWinnings({ onProgress: (msg) => setTask('checking', msg) });
        return sendJson(res, 200, { ok: true, result });
      } finally {
        taskState.running = false;
        setTask('idle', '就绪');
      }
    }

    if (method === 'POST' && pathname === '/api/task/clean') {
      if (taskState.running) {
        return sendJson(res, 409, { ok: false, error: '已有任务在运行中' });
      }
      const body = await readBody(req);
      taskState.running = true;
      setTask('cleaning', '正在清理已开奖的过期动态...');
      try {
        const result = await cleanExpired({
          unfollow: body.unfollow !== false,
          deleteRepost: body.deleteRepost !== false,
          onProgress: (msg) => setTask('cleaning', msg)
        });
        return sendJson(res, 200, { ok: true, result });
      } finally {
        taskState.running = false;
        setTask('idle', '就绪');
      }
    }

    if (method === 'POST' && pathname === '/api/webhook/test') {
      const ok = await sendWebhook('BiliRaffle 测试通知', '恭喜！你的 Webhook 推送配置已连通。');
      return sendJson(res, 200, { ok });
    }

    return sendJson(res, 404, { ok: false, error: 'API Not Found' });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message || '服务器内部错误' });
  }
}

export function createServer() {
  return http.createServer((req, res) => {
    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    if (urlObj.pathname.startsWith('/api/')) {
      handleApi(req, res, urlObj);
      return;
    }

    // 静态文件服务
    const filePath = urlObj.pathname === '/'
      ? path.join(PUBLIC_DIR, 'index.html')
      : path.join(PUBLIC_DIR, path.normalize(urlObj.pathname).replace(/^(\.\.[/\\])+/, ''));

    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath);
      const mime = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml'
      }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      fs.createReadStream(filePath).pipe(res);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createServer();
  const scheduler = new DailyScheduler(() => runOneClickFlow());
  scheduler.start();

  server.listen(PORT, '127.0.0.1', () => {
    console.log('');
    console.log('======================================================');
    console.log('  🎁 BiliRaffle B站自动抽奖面板已启动');
    console.log(`  👉 请在浏览器打开: http://localhost:${PORT}`);
    console.log('======================================================');
    console.log('');
  });
}
