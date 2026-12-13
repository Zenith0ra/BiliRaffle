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
  for (const part of cookieStr.split(';')) {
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
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [];
    if (!setCookies.length) return;
    const auth = getAuth();
    const cookies = { ...(auth.cookies || {}) };
    let changed = false;
    for (const line of setCookies) {
      const firstPart = line.split(';')[0];
      const eq = firstPart.indexOf('=');
      if (eq > 0) {
        const k = firstPart.slice(0, eq).trim();
        const v = firstPart.slice(eq + 1).trim();
        if (k && v && cookies[k] !== v) {
          cookies[k] = v;
          changed = true;
        }
      }
    }
    if (changed) {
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
        headers: { 'User-Agent': DEFAULT_UA, 'Referer': 'https://www.bilibili.com/' }
      });
      const json = await res.json();
      if (json.code === 0 && json.data) {
        const cookies = {
          ...(auth.cookies || {}),
          buvid3: json.data.b_3 || auth.cookies?.buvid3 || '',
          buvid4: json.data.b_4 || auth.cookies?.buvid4 || ''
        };
        saveAuth({ ...auth, cookies });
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

    if (RISK_CODES.has(json.code) && !options.ignoreRisk) {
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
    if (res.status === 412) {
      throw new RiskControlError('触发B站请求频率风控 (HTTP 412)', -412);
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
    const { imgKey, subKey } = await this.getWbiKeys();
    const qs = encWbi(params, imgKey, subKey);
    return this.requestJson(`${baseUrl}?${qs}`, options);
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
        }
      }
    );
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
      }
    });
    const json = await res.json();
    const data = json?.data || {};
    if (data.code === 0) {
      // 从 Set-Cookie 和返回 URL 中提取登录 Cookie
      const auth = getAuth();
      const cookies = { ...(auth.cookies || {}) };
      const setCookies = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [];
      for (const line of setCookies) {
        const first = line.split(';')[0];
        const eq = first.indexOf('=');
        if (eq > 0) {
          cookies[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
        }
      }
      if (data.url) {
        try {
          const parsed = new URL(data.url);
          for (const key of ['DedeUserID', 'DedeUserID__ckMd5', 'SESSDATA', 'bili_jct']) {
            const val = parsed.searchParams.get(key);
            if (val) cookies[key] = val;
          }
        } catch {
          // ignore
        }
      }
      saveAuth({ ...auth, cookies });
      await this.ensureFingerprint();
      const user = await this.getNavInfo();
      return { status: 'confirmed', code: 0, message: '登录成功', user };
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
    saveAuth({ ...auth, cookies: { ...(auth.cookies || {}), ...parsed } });
    await this.ensureFingerprint();
    return this.getNavInfo();
  }

  async getNavInfo() {
    const json = await this.requestJson('https://api.bilibili.com/x/web-interface/nav', {
      allowAuthError: true
    });
    const d = json?.data;
    if (!d?.isLogin) {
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
    const auth = getAuth();
    saveAuth({ ...auth, user });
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
      headers: { Referer: `https://www.bilibili.com/v/topic/detail/?topic_id=${topicId}` },
      ignoreRisk: true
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
        headers: { Referer: `https://t.bilibili.com/${businessId}` },
        ignoreRisk: true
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
