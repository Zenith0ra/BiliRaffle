import { getConfig, appendLog } from './store.js';

export async function sendWebhook(title, content) {
  const { webhook } = getConfig();
  if (!webhook?.enabled || !webhook?.url) return false;

  let parsedUrl;
  try {
    parsedUrl = new URL(webhook.url);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      appendLog('warn', 'Webhook 推送失败: URL 仅支持 http/https 协议');
      return false;
    }
  } catch {
    appendLog('warn', 'Webhook 推送失败: URL 格式不合法');
    return false;
  }

  try {
    let res;
    if (webhook.type === 'serverchan') {
      res = await fetch(webhook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ title, desp: content }).toString(),
        signal: AbortSignal.timeout(10000)
      });
    } else if (webhook.type === 'wecom') {
      res = await fetch(webhook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: { content: `### ${title}\n${content}` }
        }),
        signal: AbortSignal.timeout(10000)
      });
    } else if (webhook.type === 'dingtalk') {
      res = await fetch(webhook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: { title, text: `### ${title}\n${content}` }
        }),
        signal: AbortSignal.timeout(10000)
      });
    } else if (webhook.type === 'feishu') {
      res = await fetch(webhook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msg_type: 'text',
          content: { text: `${title}\n${content}` }
        }),
        signal: AbortSignal.timeout(10000)
      });
    } else if (webhook.type === 'bark') {
      // Preserve query params (e.g. ?sound=...) by sending Bark payload as JSON POST
      parsedUrl.pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
      res = await fetch(parsedUrl.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, body: content }),
        signal: AbortSignal.timeout(10000)
      });
    } else {
      res = await fetch(webhook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, content, time: new Date().toISOString() }),
        signal: AbortSignal.timeout(10000)
      });
    }
    if (!res.ok) {
      appendLog('warn', `Webhook 推送失败: HTTP ${res.status}`);
      return false;
    }
    const text = await res.text().catch(() => '');
    if (text) {
      try {
        const body = JSON.parse(text);
        if (
          (body?.errcode !== undefined && body.errcode !== 0) ||
          (body?.StatusCode !== undefined && body.StatusCode !== 0) ||
          (webhook.type === 'serverchan' && body?.code !== undefined && body.code !== 0) ||
          (webhook.type === 'bark' && body?.code !== undefined && body.code !== 200) ||
          (webhook.type === 'feishu' && body?.code !== undefined && body.code !== 0)
        ) {
          appendLog('warn', `Webhook 推送失败: ${body.errmsg || body.message || body.msg || JSON.stringify(body).slice(0, 120)}`);
          return false;
        }
      } catch {
        // non-JSON 2xx response is accepted
      }
    }
    return true;
  } catch (err) {
    appendLog('warn', `Webhook 推送失败: ${err.message}`);
    return false;
  }
}
