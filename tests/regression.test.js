import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// 测试使用独立的数据目录，避免修改真实登录态、配置和参与记录
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-raffle-regression-'));
process.env.BILIRAFFLE_DATA_DIR = tempDir;

const { extractQrLoginCookies, getSetCookieLines } = await import('../src/bili-api.js');
const { getDueScheduleDate, DailyScheduler } = await import('../src/scheduler.js');
const { saveConfig, getConfig, getSchedulerState } = await import('../src/store.js');
const { createServer } = await import('../src/server.js');

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function rawRequest({ port, method = 'GET', path: requestPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: requestPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function closeServer(server) {
  await new Promise((resolve) => {
    server.close(resolve);
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}

test('QR 登录 Cookie 保留 URL 编码，Set-Cookie 优先于登录 URL', () => {
  const result = extractQrLoginCookies({
    setCookieLines: [
      'SESSDATA=abc%2C123%2Cdef*99; Path=/; Domain=.bilibili.com; HttpOnly',
      'bili_jct=csrf999; Path=/'
    ],
    loginUrl: 'https://passport.biligame.com/x/passport-login/web/crossDomain?DedeUserID=10086&DedeUserID__ckMd5=md5val&SESSDATA=fromurl%2Cxxx&bili_jct=fromurl&gourl=https%3A%2F%2Fwww.bilibili.com',
    existingCookies: { buvid3: 'keep-me' }
  });
  assert.equal(result.buvid3, 'keep-me');
  assert.equal(result.SESSDATA, 'abc%2C123%2Cdef*99');
  assert.equal(result.bili_jct, 'csrf999');
  assert.equal(result.DedeUserID, '10086');
  assert.equal(result.DedeUserID__ckMd5, 'md5val');
});

test('getSetCookieLines 兼容无 getSetCookie 的响应头并正确拆分 Expires 日期', () => {
  const raw = 'SESSDATA=a%2Cb; Expires=Sat, 19 Dec 2026 12:00:00 GMT; Path=/, bili_jct=csrf123; Path=/';
  const res = { headers: { get: (name) => (name.toLowerCase() === 'set-cookie' ? raw : null) } };
  const lines = getSetCookieLines(res);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^SESSDATA=a%2Cb;/);
  assert.match(lines[1], /^ bili_jct=csrf123;/);
  const modern = { headers: { getSetCookie: () => ['x=1'] } };
  assert.deepEqual(getSetCookieLines(modern), ['x=1']);
});

test('每日定时任务按计划日期去重，并支持补跑窗口和跨午夜', () => {
  const config = { schedule: { enabled: true, dailyTime: '10:30' } };
  assert.equal(getDueScheduleDate(config, new Date(2026, 11, 19, 10, 29, 59)), null);
  assert.equal(getDueScheduleDate(config, new Date(2026, 11, 19, 10, 30, 0)), '2026-12-19');
  assert.equal(getDueScheduleDate(config, new Date(2026, 11, 19, 11, 0, 0)), '2026-12-19');
  assert.equal(getDueScheduleDate(config, new Date(2026, 11, 19, 11, 0, 1)), null);
  assert.equal(getDueScheduleDate(config, new Date(2026, 11, 19, 10, 31, 0), '2026-12-19'), null);
  assert.equal(getDueScheduleDate({ schedule: { enabled: false, dailyTime: '10:30' } }, new Date(2026, 11, 19, 10, 31, 0)), null);

  // 23:55 的计划在次日 00:05 启动，仍归到前一天的计划日期
  const lateConfig = { schedule: { enabled: true, dailyTime: '23:55' } };
  assert.equal(getDueScheduleDate(lateConfig, new Date(2026, 11, 20, 0, 5, 0)), '2026-12-19');
  assert.equal(getDueScheduleDate(lateConfig, new Date(2026, 11, 20, 0, 5, 0), '2026-12-19'), null);
  assert.equal(getDueScheduleDate(lateConfig, new Date(2026, 11, 20, 0, 26, 0)), null);
});

test('DailyScheduler 持久化计划日期，任务冲突时恢复状态并等待重试', async () => {
  saveConfig({ schedule: { enabled: true, dailyTime: '10:30' } });
  let state = {};
  let runs = 0;
  let failWithRunning = true;
  const scheduler = new DailyScheduler(
    async () => {
      runs += 1;
      if (failWithRunning) {
        const err = new Error('已有任务正在运行');
        failWithRunning = false;
        throw err;
      }
    },
    {
      now: () => new Date(2026, 11, 19, 10, 31, 0),
      getState: () => state,
      setState: (next) => { state = next; }
    }
  );
  await scheduler.tick();
  assert.equal(runs, 1);
  assert.deepEqual(state, { lastRunDate: null });
  await scheduler.tick();
  assert.equal(runs, 2);
  assert.equal(state.lastRunDate, '2026-12-19');
  await scheduler.tick();
  assert.equal(runs, 2);
  assert.equal(getConfig().schedule.enabled, true);
  // 真实 store 的 scheduler.json 也能正常读写
  saveConfig({ schedule: { enabled: false } });
  assert.equal(getSchedulerState().lastRunDate, null);
});

test('HTTP 服务校验 Host/Origin，阻止路径穿越并限制请求体', async (t) => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => closeServer(server));
  const host = `127.0.0.1:${port}`;

  const health = await rawRequest({ port, path: '/api/health' });
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.body), { ok: true, app: 'BiliRaffle' });

  const page = await rawRequest({ port, path: '/' });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.match(page.body, /BiliRaffle/);

  const badHost = await rawRequest({ port, path: '/api/health', headers: { Host: 'evil.example' } });
  assert.equal(badHost.status, 403);

  const badOrigin = await rawRequest({
    port,
    method: 'POST',
    path: '/api/task/stop',
    headers: { Host: host, Origin: 'http://evil.example', 'Content-Type': 'application/json' },
    body: '{}'
  });
  assert.equal(badOrigin.status, 403);

  const goodOrigin = await rawRequest({
    port,
    method: 'POST',
    path: '/api/task/stop',
    headers: { Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json' },
    body: '{}'
  });
  assert.equal(goodOrigin.status, 200);

  const traversal = await rawRequest({ port, path: '/%2e%2e/%2e%2e/package.json' });
  assert.equal(traversal.status, 404);
  const traversal2 = await rawRequest({ port, path: '/..%2fsrc%2fserver.js' });
  assert.equal(traversal2.status, 404);

  const badJson = await rawRequest({
    port,
    method: 'POST',
    path: '/api/config',
    headers: { Host: host, 'Content-Type': 'application/json' },
    body: '{bad'
  });
  assert.equal(badJson.status, 400);
  assert.equal(JSON.parse(badJson.body).ok, false);

  const tooLarge = await rawRequest({
    port,
    method: 'POST',
    path: '/api/config',
    headers: { Host: host, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pad: 'a'.repeat(1024 * 1024 + 100) })
  });
  assert.equal(tooLarge.status, 413);

  const emptySelection = await rawRequest({
    port,
    method: 'POST',
    path: '/api/task/participate',
    headers: { Host: host, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uniqueKeys: [] })
  });
  assert.equal(emptySelection.status, 400);
  assert.match(JSON.parse(emptySelection.body).error, /至少选择一个/);
});

test('配置写入会清洗非法数值、时间、数组和 Webhook 类型', async (t) => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => closeServer(server));

  const res = await rawRequest({
    port,
    method: 'POST',
    path: '/api/config',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      dailyMaxDynamic: -5,
      dailyMaxReserve: 999999,
      minDelayMs: 999999,
      maxDelayMs: 100,
      schedule: { enabled: true, dailyTime: '99:99' },
      sources: { topicIds: ['abc', -1, 3230836, 3230836], articleMaxPerKeyword: 999 },
      repostTexts: [],
      commentTexts: ['  ', '支持'],
      webhook: { type: 'evil', url: '  https://example.com/hook  ' }
    })
  });
  assert.equal(res.status, 200);
  const { config } = JSON.parse(res.body);
  assert.equal(config.dailyMaxDynamic, 0);
  assert.equal(config.dailyMaxReserve, 10000);
  assert.equal(config.minDelayMs, 600000);
  assert.equal(config.maxDelayMs, 600000);
  assert.equal(config.schedule.dailyTime, '10:30');
  assert.equal(config.schedule.enabled, true);
  assert.deepEqual(config.sources.topicIds, [3230836]);
  assert.equal(config.sources.articleMaxPerKeyword, 20);
  assert.ok(config.repostTexts.length > 0);
  assert.deepEqual(config.commentTexts, ['支持']);
  assert.equal(config.webhook.type, 'custom');
  assert.equal(config.webhook.url, 'https://example.com/hook');
  // 写入后重新读取配置仍保持一致
  assert.equal(getConfig().schedule.dailyTime, '10:30');
});
