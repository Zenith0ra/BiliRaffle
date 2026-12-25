import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-raffle-startup-'));
process.env.BILIRAFFLE_DATA_DIR = tempDir;

const { startServer } = await import('../src/server.js');

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function fakeScheduler() {
  return { start() {}, stop() {}, tick() {} };
}

async function closeServer(server) {
  await new Promise((resolve) => {
    server.close(resolve);
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}

test('startServer 在端口监听成功之后才调用浏览器打开，并且此时页面可访问', async (t) => {
  let openedUrl = null;
  let healthResponse = null;
  const { server } = await startServer({
    port: 0,
    scheduler: fakeScheduler(),
    runDailyJob: async () => {},
    openAfterListen: true,
    openBrowser: (url) => {
      openedUrl = url;
      // 浏览器打开瞬间就应该能访问到服务，而不是先看到无法访问的错误页
      healthResponse = fetch(`${url}/api/health`).then(async (res) => ({
        status: res.status,
        body: await res.json()
      }));
    }
  });
  t.after(() => closeServer(server));

  assert.ok(openedUrl, '监听成功后应调用 openBrowser');
  assert.match(openedUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  const health = await healthResponse;
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { ok: true, app: 'BiliRaffle' });
});

test('重复启动时识别已有 BiliRaffle 服务，不再打开新的浏览器窗口', async (t) => {
  const first = await startServer({
    port: 0,
    scheduler: fakeScheduler(),
    runDailyJob: async () => {},
    openAfterListen: false
  });
  t.after(() => closeServer(first.server));
  const port = Number(new URL(first.url).port);
  let browserCalls = 0;

  await assert.rejects(
    startServer({
      port,
      scheduler: fakeScheduler(),
      runDailyJob: async () => {},
      openAfterListen: true,
      openBrowser: () => { browserCalls += 1; }
    }),
    (err) => {
      assert.equal(err.code, 'ALREADY_RUNNING');
      assert.equal(err.url, first.url);
      return true;
    }
  );
  assert.equal(browserCalls, 0);
});

test('端口被其他程序占用时返回 EADDRINUSE 且不打开浏览器', async (t) => {
  const dummy = http.createServer((req, res) => {
    res.writeHead(404);
    res.end('not bili-raffle');
  });
  await new Promise((resolve) => dummy.listen(0, '127.0.0.1', resolve));
  t.after(() => closeServer(dummy));
  const port = dummy.address().port;
  let browserCalls = 0;

  await assert.rejects(
    startServer({
      port,
      scheduler: fakeScheduler(),
      runDailyJob: async () => {},
      openAfterListen: true,
      openBrowser: () => { browserCalls += 1; }
    }),
    (err) => {
      assert.equal(err.code, 'EADDRINUSE');
      assert.match(err.message, /已被其他程序占用/);
      return true;
    }
  );
  assert.equal(browserCalls, 0);
});
