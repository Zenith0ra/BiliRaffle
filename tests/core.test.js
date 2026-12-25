import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-raffle-core-'));
process.env.BILIRAFFLE_DATA_DIR = tempDir;

const { getMixinKey, extractWbiKey, encWbi } = await import('../src/wbi.js');
const { parseCookieString, serializeCookies } = await import('../src/bili-api.js');
const { extractDynamicIdsFromText, isPriorityRaffle } = await import('../src/discovery.js');
const { DEFAULT_CONFIG, getHistory } = await import('../src/store.js');
const { createServer } = await import('../src/server.js');

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('corrupt JSON is moved aside once instead of looping copies', () => {
  const historyPath = path.join(tempDir, 'history.json');
  fs.writeFileSync(historyPath, '{not valid json', 'utf-8');
  const first = getHistory();
  assert.deepEqual(first.wins, []);
  const backupsAfterFirst = fs.readdirSync(tempDir).filter((f) => f.startsWith('history.json.corrupt-'));
  assert.equal(backupsAfterFirst.length, 1);
  // Second read must NOT generate another backup file
  getHistory();
  const backupsAfterSecond = fs.readdirSync(tempDir).filter((f) => f.startsWith('history.json.corrupt-'));
  assert.equal(backupsAfterSecond.length, 1);
});

test('isPriorityRaffle prioritizes Arknights and Endfield official UIDs and keywords', () => {
  assert.equal(isPriorityRaffle('161775300', '普通动态', DEFAULT_CONFIG), true);
  assert.equal(isPriorityRaffle('1265652806', '普通动态', DEFAULT_CONFIG), true);
  assert.equal(isPriorityRaffle('999999', '转发抽一份明日方舟终末地周边礼盒', DEFAULT_CONFIG), true);
  assert.equal(isPriorityRaffle('999999', '普通零食抽奖', DEFAULT_CONFIG), false);
});

test('WBI mixin key and signing match Bilibili spec', () => {
  const imgUrl = 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png';
  const subUrl = 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png';
  const imgKey = extractWbiKey(imgUrl);
  const subKey = extractWbiKey(subUrl);
  assert.equal(imgKey, '7cd084941338484aae1ad9425b84077c');
  assert.equal(subKey, '4932caff0ff746eab6f01bf08b70ac45');

  const mixin = getMixinKey(imgKey + subKey);
  assert.equal(mixin.length, 32);
  assert.equal(mixin, 'ea1db124af3c7062474693fa704f4ff8');

  const qs = encWbi({ foo: '114', bar: '514' }, imgKey, subKey);
  assert.match(qs, /^bar=514&foo=114&wts=\d+&w_rid=[0-9a-f]{32}$/);
});

test('Cookie parser and serializer round-trip', () => {
  const raw = 'SESSDATA=abc%2C123; bili_jct=csrf999; DedeUserID=10086';
  const parsed = parseCookieString(raw);
  assert.equal(parsed.SESSDATA, 'abc%2C123');
  assert.equal(parsed.bili_jct, 'csrf999');
  assert.equal(parsed.DedeUserID, '10086');
  assert.equal(serializeCookies(parsed), raw);
});

test('extractDynamicIdsFromText extracts t.bilibili.com and opus links', () => {
  const html = `
    <a href="https://t.bilibili.com/987654321098765432">动态1</a>
    <a href="https://www.bilibili.com/opus/112233445566778899">动态2</a>
    <a href="https://m.bilibili.com/dynamic/987654321098765432">重复动态1</a>
  `;
  const ids = extractDynamicIdsFromText(html);
  assert.deepEqual(ids.sort(), ['112233445566778899', '987654321098765432']);
});

test('Web server starts and serves UI + /api/state', async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /BiliRaffle/);

    const stateRes = await fetch(`http://127.0.0.1:${port}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.ok, true);
    assert.equal(typeof state.config.dailyMaxDynamic, 'number');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
