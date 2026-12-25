import { encWbi, extractWbiKey } from './wbi.js';
import { getAuth, saveAuth } from './store.js';

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export class RiskControlError extends Error {
  constructor(message, code, raw = null) {
    super(message);
    this.name = 'RiskControlError';
    this.code = code;
    this.raw = raw;
  }
}

export class AuthError extends Error {
  constructor(message, code = -101) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

// 触发风控或验证码时的错误码（遇到立即熔断停止，绝不强行绕过）
// 注意：22014 为“已关注”，12051 为“重复评论”，均属于正常业务返回，不应触发风控熔断
const RISK_CODES = new Set([-352, -412, -509, 4126021]);

export function parseCookieString(cookieStr) {
  const out = {};
  if (!cookieStr) return out;
  const cleaned = String(cookieStr).trim().replace(/^cookie\s*:\s*/i, '');
  for (const part of cleaned.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k) out[k] = v;
    }
  }
  return out;
}

export function serializeCookies(cookies) {
  return Object.entries(cookies || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

const QR_LOGIN_COOKIE_KEYS = ['DedeUserID', 'DedeUserID__ckMd5', 'SESSDATA', 'bili_jct'];

function getRawQueryParam(urlString, name) {
  const queryStart = urlString.indexOf('?');
  if (queryStart < 0) return null;
  const hashStart = urlString.indexOf('#', queryStart);
  const query = urlString.slice(queryStart + 1, hashStart < 0 ? undefined : hashStart);
  for (const part of query.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch {
      // 保留原始 key
    }
    if (key === name) return eq >= 0 ? part.slice(eq + 1) : '';
  }
  return null;
}

// 登录 URL 中的 SESSDATA 等值是 URL 编码过的，必须保留原样写入 Cookie，
// 不能用 URLSearchParams.get 解码后再保存（会把 %2C 变成逗号，导致登录态失效）。
// 同时以 Set-Cookie 为准，登录 URL 只作为缺失字段的兜底。
const FINGERPRINT_COOKIE_KEYS = new Set(['buvid3', 'buvid4', 'b_nut', '_uuid']);

function keepFingerprintCookies(cookies) {
  const out = {};
  for (const [k, v] of Object.entries(cookies || {})) {
    if (FINGERPRINT_COOKIE_KEYS.has(k) && v) out[k] = v;
  }
  return out;
}

function applySetCookiePairs(target, setCookieLines) {
  let changed = false;
  for (const line of setCookieLines) {
    const first = String(line).split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      const key = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (key && value && target[key] !== value) {
        target[key] = value;
        changed = true;
      }
    }
  }
  return changed;
}

export function extractQrLoginCookies({ setCookieLines = [], loginUrl = '', existingCookies = {} } = {}) {
  const cookies = { ...existingCookies };
  if (loginUrl) {
    try {
      new URL(loginUrl);
      for (const key of QR_LOGIN_COOKIE_KEYS) {
        const raw = getRawQueryParam(loginUrl, key);
        if (raw) cookies[key] = raw;
      }
    } catch {
      // 登录 URL 不合法时仅使用 Set-Cookie
    }
  }
  applySetCookiePairs(cookies, setCookieLines);
  return cookies;
}

// 兼容没有 Headers.getSetCookie 的旧版 Node 18；按逗号拆分时避开 Expires 中的日期逗号
export function getSetCookieLines(res) {
  if (typeof res?.headers?.getSetCookie === 'function') {
    return res.headers.getSetCookie();
  }
  const raw = res?.headers?.get?.('set-cookie');
  if (!raw) return [];
  return raw.split(/,(?=\s*[^;,=\s]+=)/);
}

export class BiliClient {
  constructor() {
    this.wbiKeys = null;
    this.wbiFetchedAt = 0;
  }

  getCookies() {
    return getAuth().cookies || {};
  }

  getCsrf() {
    return this.getCookies().bili_jct || '';
  }

  getUid() {
    const auth = getAuth();
    return String(auth.user?.mid || auth.cookies?.DedeUserID || '');
  }

  mergeSetCookies(res) {
    const setCookies = getSetCookieLines(res);
    if (!setCookies.length) return;
    const auth = getAuth();
    const cookies = { ...(auth.cookies || {}) };
    if (applySetCookiePairs(cookies, setCookies)) {
      saveAuth({ ...auth, cookies });
    }
  }

  buildHeaders(extra = {}) {
    const cookies = this.getCookies();
    const headers = {
      'User-Agent': DEFAULT_UA,
      'Referer': 'https://www.bilibili.com/',
      'Origin': 'https://www.bilibili.com',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...extra
    };
    const cookieHeader = serializeCookies(cookies);
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }
    return headers;
  }

  async ensureFingerprint() {
    const auth = getAuth();
    if (auth.cookies?.buvid3 && auth.cookies?.buvid4) return;
    try {
      const res = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
        headers: { 'User-Agent': DEFAULT_UA, 'Referer': 'https://www.bilibili.com/' },
        signal: AbortSignal.timeout(10000)
      });
      const json = await res.json();
      if (json.code === 0 && json.data) {
        // Re-read auth after await so concurrent login/logout isn't clobbered
        const latest = getAuth();
        const cookies = {
          ...(latest.cookies || {}),
          buvid3: json.data.b_3 || latest.cookies?.buvid3 || '',
          buvid4: json.data.b_4 || latest.cookies?.buvid4 || ''
        };
        saveAuth({ ...latest, cookies });
      }
    } catch {
      // ignore fingerprint init failure
    }
  }

  async requestJson(url, options = {}) {
    await this.ensureFingerprint();
    const method = options.method || 'GET';
    const headers = this.buildHeaders(options.headers || {});
    let body = options.body;

    if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      body = JSON.stringify(options.json);
    } else if (options.form !== undefined) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=utf-8';
      body = new URLSearchParams(options.form).toString();
    }

    const res = await fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(options.timeoutMs || 15000)
    });

    this.mergeSetCookies(res);

    if (res.status === 412) {
      throw new RiskControlError('触发B站请求频率风控 (HTTP 412)，已自动停止以保护账号', -412);
    }

    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`接口返回非JSON响应 (HTTP ${res.status}): ${text.slice(0, 120)}`);
    }

    if (json?.data?.v_voucher) {
      throw new RiskControlError('触发B站人机验证风控 (v_voucher)，已自动暂停任务', -352, json);
    }

    if (json.code === -101 || json.code === -111) {
      if (!options.allowAuthError) {
        throw new AuthError(`登录态失效或CSRF校验失败 (code=${json.code}: ${json.message})`, json.code);
      }
    }

    if (RISK_CODES.has(json.code)) {
      throw new RiskControlError(
        `触发B站风控限制 (code=${json.code}: ${json.message || '请稍后再试'})`,
        json.code,
        json
      );
    }

    return json;
  }

  async requestText(url, options = {}) {
    await this.ensureFingerprint();
    const res = await fetch(url, {
      method: 'GET',
      headers: this.buildHeaders(options.headers || {}),
      signal: AbortSignal.timeout(options.timeoutMs || 15000)
    });
    this.mergeSetCookies(res);
    if (res.status === 412) {
      throw new RiskControlError('触发B站请求频率风控 (HTTP 412)', -412);
    }
    if (!res.ok) {
      throw new Error(`页面请求失败 (HTTP ${res.status})`);
    }
    return res.text();
  }

  async getWbiKeys(force = false) {
    const now = Date.now();
    if (!force && this.wbiKeys && now - this.wbiFetchedAt < 30 * 60 * 1000) {
      return this.wbiKeys;
    }
    const json = await this.requestJson('https://api.bilibili.com/x/web-interface/nav', {
      allowAuthError: true
    });
    const wbiImg = json?.data?.wbi_img;
    if (!wbiImg?.img_url || !wbiImg?.sub_url) {
      throw new Error('无法获取 B站 WBI 签名密钥');
    }
    this.wbiKeys = {
      imgKey: extractWbiKey(wbiImg.img_url),
      subKey: extractWbiKey(wbiImg.sub_url)
    };
    this.wbiFetchedAt = now;
    return this.wbiKeys;
  }

  async requestWbiJson(baseUrl, params = {}, options = {}) {
    const keys = await this.getWbiKeys();
    const qs = encWbi(params, keys.imgKey, keys.subKey);
    const res = await this.requestJson(`${baseUrl}?${qs}`, options);
    // Retry once with refreshed WBI keys if Bilibili rejects signature
    if (res && (res.code === -400 || res.code === -403)) {
      const fresh = await this.getWbiKeys(true);
      const retryQs = encWbi(params, fresh.imgKey, fresh.subKey);
      return this.requestJson(`${baseUrl}?${retryQs}`, options);
    }
    return res;
  }

  // ==================== 认证与账号 ====================

  async generateQrCode() {
    await this.ensureFingerprint();
    const res = await fetch(
      'https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=main-fe-header',
      {
        headers: {
          'User-Agent': DEFAULT_UA,
          'Referer': 'https://passport.bilibili.com/login'
        },
        signal: AbortSignal.timeout(15000)
      }
    );
    if (!res.ok) {
      throw new Error(`生成登录二维码失败: HTTP ${res.status}`);
    }
    const json = await res.json();
    if (json.code !== 0) {
      throw new Error(`生成登录二维码失败: ${json.message}`);
    }
    return {
      url: json.data.url,
      qrcodeKey: json.data.qrcode_key
    };
  }

  async pollQrCode(qrcodeKey) {
    const url = `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(qrcodeKey)}&source=main-fe-header`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': DEFAULT_UA,
        'Referer': 'https://passport.bilibili.com/login'
      },
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) {
      throw new Error(`查询扫码状态失败: HTTP ${res.status}`);
    }
    const json = await res.json();
    const data = json?.data || {};
    if (data.code === 0) {
      // 从 Set-Cookie 和返回 URL 中提取登录 Cookie（仅保留设备指纹，防止切换账号时混入旧 Cookie）
      const auth = getAuth();
      const baseCookies = keepFingerprintCookies(auth.cookies);
      const setCookies = getSetCookieLines(res);
      const mergedCookies = extractQrLoginCookies({
        setCookieLines: setCookies,
        loginUrl: data.url || '',
        existingCookies: baseCookies
      });
      saveAuth({ ...auth, cookies: mergedCookies, user: null });
      let user = null;
      try {
        await this.ensureFingerprint();
        user = await this.getNavInfo();
      } catch {
        // 登录 Cookie 已落盘，账号信息拉取失败不应把成功登录误报为失败
      }
      return {
        status: 'confirmed',
        code: 0,
        message: user ? '登录成功' : '登录成功，账号信息将在刷新后同步',
        user
      };
    }
    if (data.code === 86090) {
      return { status: 'scanned', code: 86090, message: '已扫码，请在手机B站点击确认' };
    }
    if (data.code === 86101) {
      return { status: 'waiting', code: 86101, message: '等待扫码' };
    }
    if (data.code === 86038) {
      return { status: 'expired', code: 86038, message: '二维码已过期，请刷新' };
    }
    return { status: 'unknown', code: data.code, message: data.message || '未知状态' };
  }

  async setManualCookie(cookieStr) {
    const parsed = parseCookieString(cookieStr);
    if (!parsed.SESSDATA || !parsed.bili_jct) {
      throw new Error('Cookie 至少需要包含 SESSDATA 和 bili_jct 字段');
    }
    const auth = getAuth();
    const previousAuth = { cookies: { ...(auth.cookies || {}) }, user: auth.user || null };
    try {
      const nextCookies = { ...keepFingerprintCookies(auth.cookies), ...parsed };
      saveAuth({ ...auth, cookies: nextCookies, user: null });
      await this.ensureFingerprint();
      const user = await this.getNavInfo();
      if (!user) {
        throw new Error('Cookie 无效或已过期，请重新登录');
      }
      return user;
    } catch (err) {
      // 校验失败时恢复原登录态，避免把原本可用的 Cookie 覆盖掉
      saveAuth({ ...auth, cookies: previousAuth.cookies, user: previousAuth.user });
      throw err;
    }
  }

  async getNavInfo() {
    const startSess = this.getCookies().SESSDATA || '';
    const json = await this.requestJson('https://api.bilibili.com/x/web-interface/nav', {
      allowAuthError: true
    });
    const d = json?.data;
    const latest = getAuth();
    const currentSess = latest.cookies?.SESSDATA || '';
    // Avoid writing stale user info back if user logged out/switched while request was in flight
    if (currentSess !== startSess) {
      return null;
    }
    if (!d?.isLogin) {
      if (latest.user) {
        saveAuth({ ...latest, user: null });
      }
      return null;
    }
    const user = {
      mid: String(d.mid),
      uname: d.uname,
      face: d.face,
      level: d.level_info?.current_level ?? 0,
      coins: d.money ?? 0,
      vipType: d.vipType ?? 0
    };
    saveAuth({ ...latest, user });
    return user;
  }

  // ==================== 抽奖发现与核验 ====================

  async searchArticles(keyword, page = 1) {
    return this.requestWbiJson('https://api.bilibili.com/x/web-interface/wbi/search/type', {
      search_type: 'article',
      keyword,
      order: 'pubdate',
      page,
      page_size: 20
    }, {
      headers: { Referer: 'https://search.bilibili.com/' }
    });
  }

  async getArticleHtml(cvid) {
    return this.requestText(`https://www.bilibili.com/read/cv${cvid}`, {
      headers: {
        Referer: 'https://www.bilibili.com/',
        Accept: 'text/html,application/xhtml+xml'
      }
    });
  }

  async getTopicCards(topicId, offset = '') {
    const params = {
      topic_id: topicId,
      sort_by: 3, // 最新排序
      page_size: 20,
      source: 'Web'
    };
    if (offset) params.offset = offset;
    const qs = new URLSearchParams(params).toString();
    return this.requestJson(`https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/topic?${qs}`, {
      headers: { Referer: `https://www.bilibili.com/v/topic/detail/?topic_id=${topicId}` }
    });
  }

  async getSpaceDynamics(hostMid, offset = '') {
    const params = {
      host_mid: String(hostMid),
      offset,
      timezone_offset: -480,
      platform: 'web',
      features: 'itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote,forwardListHidden,decorationCard,commentsNewVersion,onlyfansAssetsV2,ugcDelete,onlyfansQaCard'
    };
    return this.requestWbiJson('https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space', params, {
      headers: { Referer: `https://space.bilibili.com/${hostMid}/dynamic` }
    });
  }

  async getFollowingDynamics(offset = '') {
    const params = new URLSearchParams({
      type: 'all',
      timezone_offset: '-480',
      features: 'itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote,forwardListHidden,decorationCard,commentsNewVersion'
    });
    if (offset) params.set('offset', offset);
    return this.requestJson(`https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/all?${params.toString()}`, {
      headers: { Referer: 'https://t.bilibili.com/' }
    });
  }

  async getDynamicDetail(dynId) {
    const params = new URLSearchParams({
      id: String(dynId),
      timezone_offset: '-480',
      features: 'itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote,forwardListHidden,decorationCard,commentsNewVersion'
    });
    return this.requestJson(`https://api.bilibili.com/x/polymer/web-dynamic/v1/detail?${params.toString()}`, {
      headers: { Referer: `https://t.bilibili.com/${dynId}` }
    });
  }

  async getLotteryNotice(businessId, businessType = 1) {
    const params = new URLSearchParams({
      business_id: String(businessId),
      business_type: String(businessType),
      web_location: '333.1330'
    });
    return this.requestJson(
      `https://api.vc.bilibili.com/lottery_svr/v1/lottery_svr/lottery_notice?${params.toString()}`,
      {
        headers: { Referer: `https://t.bilibili.com/${businessId}` }
      }
    );
  }

  // ==================== 抽奖执行动作 ====================

  async repostDynamic(dynId, text = '') {
    const csrf = this.getCsrf();
    const url = `https://api.bilibili.com/x/dynamic/feed/create/dyn?csrf=${encodeURIComponent(csrf)}&platform=web`;
    const cleanText = (!text || text === '(留空)' || text === '转发动态') ? '' : text;
    const body = {
      dyn_req: {
        content: {
          contents: cleanText
            ? [{ raw_text: cleanText, type: 1, biz_id: '' }]
            : []
        },
        scene: 4,
        attach_card: null
      },
      web_repost_src: {
        dyn_id_str: String(dynId)
      }
    };
    return this.requestJson(url, {
      method: 'POST',
      json: body,
      headers: { Referer: `https://t.bilibili.com/${dynId}` }
    });
  }

  async likeDynamic(dynId, up = 1) {
    const csrf = this.getCsrf();
    const url = `https://api.bilibili.com/x/dynamic/feed/dyn/thumb?csrf=${encodeURIComponent(csrf)}`;
    return this.requestJson(url, {
      method: 'POST',
      json: {
        dyn_id_str: String(dynId),
        up, // 1=点赞, 2=取消点赞
        spmid: '333.1369.0.0'
      },
      headers: { Referer: `https://t.bilibili.com/${dynId}` }
    });
  }

  async commentDynamic(commentIdStr, commentType, message) {
    const csrf = this.getCsrf();
    return this.requestJson('https://api.bilibili.com/x/v2/reply/add', {
      method: 'POST',
      form: {
        oid: String(commentIdStr),
        type: String(commentType),
        message,
        plat: '1',
        csrf
      },
      headers: { Referer: 'https://t.bilibili.com/' }
    });
  }

  async followUser(fid, act = 1) {
    const csrf = this.getCsrf();
    return this.requestJson('https://api.bilibili.com/x/relation/modify', {
      method: 'POST',
      form: {
        fid: String(fid),
        act: String(act), // 1=关注, 2=取关
        re_src: '11',
        csrf
      },
      headers: { Referer: `https://space.bilibili.com/${fid}` }
    });
  }

  async getRelationTags() {
    return this.requestJson('https://api.bilibili.com/x/relation/tags', {
      headers: { Referer: 'https://space.bilibili.com/' }
    });
  }

  async createRelationTag(tagName) {
    const csrf = this.getCsrf();
    return this.requestJson('https://api.bilibili.com/x/relation/tag/create', {
      method: 'POST',
      form: { tag: tagName, csrf },
      headers: { Referer: 'https://space.bilibili.com/' }
    });
  }

  async addUserToRelationTag(fid, tagId) {
    const csrf = this.getCsrf();
    return this.requestJson('https://api.bilibili.com/x/relation/tags/addUsers', {
      method: 'POST',
      form: {
        fids: String(fid),
        tagids: String(tagId),
        csrf
      },
      headers: { Referer: 'https://space.bilibili.com/' }
    });
  }

  async reserveEvent(sid) {
    const csrf = this.getCsrf();
    return this.requestJson('https://api.bilibili.com/x/space/reserve', {
      method: 'POST',
      form: {
        sid: String(sid),
        jsonp: 'jsonp',
        csrf
      },
      headers: { Referer: 'https://t.bilibili.com/' }
    });
  }

  async removeDynamic(dynId) {
    const csrf = this.getCsrf();
    return this.requestJson(
      `https://api.bilibili.com/x/dynamic/feed/operate/remove?csrf=${encodeURIComponent(csrf)}`,
      {
        method: 'POST',
        json: { dyn_id_str: String(dynId) },
        headers: { Referer: 'https://t.bilibili.com/' }
      }
    );
  }

  // ==================== 中奖通知检测 ====================

  async getUnreadMessages() {
    return this.requestJson('https://api.bilibili.com/x/msgfeed/unread', {
      headers: { Referer: 'https://message.bilibili.com/' }
    });
  }

  async getAtMessages() {
    return this.requestJson('https://api.bilibili.com/x/msgfeed/at?build=0&mobi_app=web', {
      headers: { Referer: 'https://message.bilibili.com/' }
    });
  }

  async getPrivateSessions() {
    return this.requestJson(
      'https://api.vc.bilibili.com/session_svr/v1/session_svr/get_sessions?session_type=1&group_fold=1&unfollow_fold=0&sort_rule=2&size=20',
      {
        headers: { Referer: 'https://message.bilibili.com/' }
      }
    );
  }
}

export const biliClient = new BiliClient();
