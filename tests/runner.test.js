import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-raffle-runner-'));
process.env.BILIRAFFLE_DATA_DIR = tempDir;

const { biliClient, RiskControlError, AuthError } = await import('../src/bili-api.js');
const { participateOne, participateBatch, checkWinnings, cleanExpired } = await import('../src/runner.js');
const { verifyDynamicCandidate, discoverAllRaffles } = await import('../src/discovery.js');
const { getHistory, saveHistory } = await import('../src/store.js');

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const realSetTimeout = globalThis.setTimeout;
async function fastTimers(fn) {
  // runner 内的随机等待在测试里改为 0ms，避免测试耗时数秒
  globalThis.setTimeout = (callback, _ms, ...args) => realSetTimeout(callback, 0, ...args);
  try {
    return await fn();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
}

async function withStubs(stubs, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(stubs)) {
    saved.set(key, Object.prototype.hasOwnProperty.call(biliClient, key) ? biliClient[key] : undefined);
    biliClient[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete biliClient[key];
      else biliClient[key] = value;
    }
  }
}

const baseConfig = { enableLike: false, repostTexts: ['测试转发'], commentTexts: ['测试评论'] };

test('participateOne: 已关注(22014)不算新关注，也不标记 followedByTool', async () => {
  const followCalls = [];
  let repostCalls = 0;
  const result = await fastTimers(() => withStubs({
    getUid: () => '999',
    followUser: async (uid, act) => {
      followCalls.push([uid, act]);
      return { code: 22014, message: '已关注' };
    },
    repostDynamic: async () => {
      repostCalls += 1;
      return { code: 0, data: { dyn_id_str: 'repost1' } };
    }
  }, () => participateOne({
    kind: 'official',
    dynId: 'd1',
    upUid: '456',
    requirements: { needFollow: true, needRepost: true }
  }, baseConfig, null)));

  assert.deepEqual(followCalls, [['456', 1]]);
  assert.equal(repostCalls, 1);
  assert.equal(result.followed, false);
  assert.equal(result.followedByTool, false);
  assert.equal(result.repostDynId, 'repost1');
});

test('participateOne: 关注失败(22002)直接报错，不继续转发/评论', async () => {
  let repostCalls = 0;
  await assert.rejects(
    withStubs({
      getUid: () => '999',
      followUser: async () => ({ code: 22002, message: '根据对方设置，您无法关注' }),
      repostDynamic: async () => { repostCalls += 1; return { code: 0 }; },
      commentDynamic: async () => { repostCalls += 1; return { code: 0 }; }
    }, () => participateOne({
      kind: 'official',
      dynId: 'd1',
      upUid: '456',
      requirements: { needFollow: true, needRepost: true, needComment: true },
      commentIdStr: 'c1'
    }, baseConfig, null)),
    /关注失败 \(code=22002/
  );
  assert.equal(repostCalls, 0);
});

test('participateOne: 本次新关注成功时标记 followedByTool', async () => {
  const result = await fastTimers(() => withStubs({
    getUid: () => '999',
    followUser: async () => ({ code: 0, message: '0' }),
    repostDynamic: async () => ({ code: 0, data: { dyn_id_str: 'repost2' } })
  }, () => participateOne({
    kind: 'official',
    dynId: 'd2',
    upUid: '456',
    requirements: { needFollow: true, needRepost: true }
  }, baseConfig, null)));

  assert.equal(result.followed, true);
  assert.equal(result.followedByTool, true);
  assert.equal(result.repostDynId, 'repost2');
});

test('participateOne: 转发后评论触发风控时带回 partialResult', async () => {
  await assert.rejects(
    fastTimers(() => withStubs({
      getUid: () => '999',
      repostDynamic: async () => ({ code: 0, data: { dyn_id_str: 'repost3' } }),
      commentDynamic: async () => { throw new RiskControlError('评论触发风控'); }
    }, () => participateOne({
      kind: 'official',
      dynId: 'd3',
      upUid: '999',
      commentIdStr: 'c1',
      requirements: { needFollow: true, needRepost: true, needComment: true }
    }, baseConfig, null))),
    (err) => {
      assert.ok(err instanceof RiskControlError);
      assert.equal(err.partialResult.repostDynId, 'repost3');
      assert.equal(err.partialResult.followedByTool, false);
      return true;
    }
  );
});

test('cleanExpired: 只取关工具新关注的 UP，保留仍活跃 UP，失败不标记 cleaned', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const expired = nowSec - 7200;
  const active = nowSec + 7200;
  const entry = (key, upUid, extra = {}) => ({
    uniqueKey: key,
    dynId: `dyn_${key}`,
    repostDynId: `repost_${key}`,
    kind: 'official',
    title: `抽奖 ${key}`,
    upUid,
    upName: `UP ${upUid}`,
    url: 'https://t.bilibili.com/1',
    lotteryTime: expired,
    followed: true,
    followedByTool: true,
    cleaned: false,
    won: false,
    winChecked: false,
    ...extra
  });
  saveHistory({
    participated: {
      a: entry('a', '777'),
      a2: entry('a2', '777'),
      legacy: entry('legacy', '888', { followedByTool: false }),
      active_same_up: entry('active_same_up', '999', { lotteryTime: active }),
      c: entry('c', '999'),
      d: entry('d', '555')
    },
    dailyStats: {},
    wins: []
  });

  const removed = [];
  const follows = [];
  const stats = await fastTimers(() => withStubs({
    getNavInfo: async () => ({ mid: '1' }),
    removeDynamic: async (repostId) => {
      removed.push(repostId);
      return { code: 0 };
    },
    followUser: async (uid, act) => {
      follows.push([uid, act]);
      if (uid === '555') return { code: 11010, message: '操作失败' };
      return { code: 0 };
    }
  }, () => cleanExpired({ unfollow: true, deleteRepost: true })));

  assert.deepEqual(removed.sort(), ['repost_a', 'repost_a2', 'repost_c', 'repost_d', 'repost_legacy']);
  assert.deepEqual(follows, [['777', 2], ['555', 2]]);
  assert.equal(stats.deletedReposts, 5);
  assert.equal(stats.unfollowed, 1);
  assert.equal(stats.failed, 1);
  const history = getHistory();
  assert.equal(history.participated.a.cleaned, true);
  assert.equal(history.participated.a2.cleaned, true);
  assert.equal(history.participated.a.repostDynId, '');
  assert.equal(history.participated.legacy.cleaned, true);
  assert.equal(history.participated.c.cleaned, true);
  assert.equal(history.participated.d.cleaned, false);
  assert.equal(history.participated.active_same_up.cleaned, false);
});

test('checkWinnings: 风控前已核验的结果会先落盘，再向上抛出错误', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const entry = (key, dynId) => ({
    uniqueKey: key,
    dynId,
    kind: 'official',
    title: `抽奖 ${key}`,
    upName: 'UP',
    url: 'https://t.bilibili.com/1',
    lotteryTime: nowSec - 3600,
    winChecked: false,
    won: false,
    cleaned: false
  });
  saveHistory({
    participated: { a: entry('a', 'd1'), b: entry('b', 'd2') },
    dailyStats: {},
    wins: []
  });
  let noticeCalls = 0;
  await assert.rejects(
    fastTimers(() => withStubs({
      getNavInfo: async () => ({ mid: '123' }),
      getLotteryNotice: async (dynId) => {
        noticeCalls += 1;
        if (dynId === 'd1') {
          return {
            code: 0,
            data: {
              status: 1,
              first_prize_cmt: '奖品A',
              second_prize_cmt: '',
              third_prize_cmt: '',
              lottery_result: {
                first_prize_result: [{ uid: 123 }],
                second_prize_result: [],
                third_prize_result: []
              }
            }
          };
        }
        throw new RiskControlError('核验时触发风控');
      }
    }, () => checkWinnings())),
    /核验时触发风控/
  );
  assert.equal(noticeCalls, 2);
  const history = getHistory();
  assert.equal(history.participated.a.winChecked, true);
  assert.equal(history.participated.a.won, true);
  assert.equal(history.participated.b.winChecked, false);
  assert.equal(history.wins.length, 1);
  assert.equal(history.wins[0].id, 'win_d1');
});

test('checkWinnings: 收到停止信号后不再请求开奖结果', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  saveHistory({
    participated: {
      a: {
        uniqueKey: 'a',
        dynId: 'd1',
        kind: 'official',
        title: '抽奖 a',
        upName: 'UP',
        url: 'https://t.bilibili.com/1',
        lotteryTime: nowSec - 3600,
        winChecked: false,
        won: false,
        cleaned: false
      }
    },
    dailyStats: {},
    wins: []
  });
  let noticeCalls = 0;
  let unreadCalls = 0;
  const result = await fastTimers(() => withStubs({
    getNavInfo: async () => ({ mid: '123' }),
    getLotteryNotice: async () => { noticeCalls += 1; return { code: 0 }; },
    getUnreadMessages: async () => { unreadCalls += 1; return { code: 0, data: {} }; }
  }, () => checkWinnings({ shouldStop: () => true })));

  assert.equal(result.stopped, true);
  assert.equal(result.checkedCount, 0);
  assert.equal(noticeCalls, 0);
  assert.equal(unreadCalls, 0);
});

test('verifyDynamicCandidate: 登录态失效时向上抛出 AuthError', async () => {
  const item = {
    id_str: 'd-auth',
    modules: {
      module_author: { mid: '1', name: 'UP' },
      module_dynamic: { desc: { text: '互动抽奖 转发' } }
    },
    basic: { comment_id_str: 'c-auth', comment_type: 17 }
  };
  await assert.rejects(
    withStubs({
      getLotteryNotice: async () => { throw new AuthError('登录态失效'); }
    }, () => verifyDynamicCandidate('d-auth', item, '测试', baseConfig, { participated: {} }, null, () => false)),
    AuthError
  );
});

test('discoverAllRaffles: 登录态失效时停止扫描并抛出 AuthError', async () => {
  const fail = async () => { throw new AuthError('登录态失效'); };
  await assert.rejects(
    withStubs({
      getSpaceDynamics: fail,
      searchArticles: fail,
      getTopicCards: fail,
      getFollowingDynamics: fail
    }, () => discoverAllRaffles({ onProgress: () => {} })),
    AuthError
  );
});

test('participateBatch: 关注分组接口触发风控时立即熔断', async () => {
  await assert.rejects(
    withStubs({
      getNavInfo: async () => ({ mid: '1' }),
      getRelationTags: async () => { throw new RiskControlError('分组接口风控'); }
    }, () => participateBatch([], {})),
    RiskControlError
  );
});

test('participateBatch: 要求@好友的抽奖明确跳过，不执行关注/转发/评论', async () => {
  let sideEffects = 0;
  const summary = await withStubs({
    getNavInfo: async () => ({ mid: '1' }),
    getRelationTags: async () => ({ data: [] }),
    createRelationTag: async () => ({ code: 0, data: { tagid: 1 } }),
    followUser: async () => { sideEffects += 1; return { code: 0 }; },
    repostDynamic: async () => { sideEffects += 1; return { code: 0 }; },
    commentDynamic: async () => { sideEffects += 1; return { code: 0 }; }
  }, () => participateBatch([{
    uniqueKey: 'dyn_at',
    kind: 'official',
    dynId: 'dyn_at',
    upUid: '123',
    upName: 'UP',
    title: '@好友抽奖',
    requirements: { needFollow: true, needRepost: true, needComment: true, atNum: 2 }
  }], {}));
  assert.equal(summary.skipped, 1);
  assert.equal(summary.atSkipped, 1);
  assert.equal(summary.attempted, 0);
  assert.equal(summary.succeeded, 0);
  assert.equal(sideEffects, 0);
});

test('participateOne: 纯评论抽奖评论失败时抛出错误且不附带 partialResult', async () => {
  await assert.rejects(
    fastTimers(() => withStubs({
      getUid: () => '999',
      commentDynamic: async () => { throw new RiskControlError('评论风控'); }
    }, () => participateOne({
      kind: 'keyword',
      dynId: 'd_cmt_only',
      upUid: '999',
      commentIdStr: 'c_only',
      requirements: { needFollow: false, needRepost: false, needComment: true }
    }, baseConfig, null))),
    (err) => {
      assert.ok(err instanceof RiskControlError);
      assert.equal(err.partialResult, undefined);
      return true;
    }
  );
  await assert.rejects(
    fastTimers(() => withStubs({
      getUid: () => '999',
      commentDynamic: async () => ({ code: 12002, message: '评论已关闭' })
    }, () => participateOne({
      kind: 'keyword',
      dynId: 'd_cmt_only_2',
      upUid: '999',
      commentIdStr: 'c_only_2',
      requirements: { needFollow: false, needRepost: false, needComment: true }
    }, baseConfig, null))),
    /评论失败 \(code=12002/
  );
});

test('cleanExpired: 不取关曾经中过奖的 UP 主', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const expired = nowSec - 7200;
  saveHistory({
    participated: {
      won_entry: {
        uniqueKey: 'won_entry', dynId: 'd_won', repostDynId: '', kind: 'official',
        title: '中奖抽奖', upUid: '424242', upName: '欧皇UP', url: 'https://t.bilibili.com/1',
        lotteryTime: expired, followed: true, followedByTool: true, cleaned: true, won: true, winChecked: true
      },
      lost_same_up: {
        uniqueKey: 'lost_same_up', dynId: 'd_lost', repostDynId: 'r_lost', kind: 'official',
        title: '未中抽奖', upUid: '424242', upName: '欧皇UP', url: 'https://t.bilibili.com/2',
        lotteryTime: expired, followed: true, followedByTool: true, cleaned: false, won: false, winChecked: true
      }
    },
    dailyStats: {},
    wins: []
  });
  const unfollows = [];
  await fastTimers(() => withStubs({
    getNavInfo: async () => ({ mid: '1' }),
    removeDynamic: async () => ({ code: 0 }),
    followUser: async (uid, act) => { unfollows.push([uid, act]); return { code: 0 }; }
  }, () => cleanExpired({ unfollow: true, deleteRepost: true })));
  assert.deepEqual(unfollows, []);
});

test('requestWbiJson: 签名失效(-403)时刷新 WBI 密钥并重试一次', async () => {
  let wbiCalls = 0;
  let reqCalls = 0;
  const res = await withStubs({
    getWbiKeys: async (force = false) => {
      wbiCalls += 1;
      return force ? { imgKey: 'b'.repeat(32), subKey: 'c'.repeat(32) } : { imgKey: 'a'.repeat(32), subKey: 'd'.repeat(32) };
    },
    requestJson: async () => {
      reqCalls += 1;
      return reqCalls === 1 ? { code: -403, message: '签名过期' } : { code: 0, data: { ok: true } };
    }
  }, () => biliClient.requestWbiJson('https://api.bilibili.com/test', { a: 1 }));
  assert.equal(wbiCalls, 2);
  assert.equal(reqCalls, 2);
  assert.equal(res.code, 0);
});
