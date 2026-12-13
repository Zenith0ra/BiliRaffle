import { getConfig, appendLog } from './store.js';

export async function sendWebhook(title, content) {
  const { webhook } = getConfig();
  if (!webhook?.enabled || !webhook?.url) return false;

  try {
    let res;
    if (webhook.type === 'serverchan') {
      res = await fetch(webhook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ title, desp: content }).toString()
      });
    } else if (webhook.type === 'wecom') {
      res = await fetch(webhook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: { content: `### ${title}\n${content}` }
        })
      });
    } else if (webhook.type === 'dingtalk') {
      res = await fetch(webhook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: { title, text: `### ${title}\n${content}` }
        })
      });
    } else if (webhook.type === 'feishu') {
      res = await fetch(webhook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msg_type: 'text',
          content: { text: `${title}\n${content}` }
        })
      });
    } else if (webhook.type === 'bark') {
      const base = webhook.url.replace(/\/+$/, '');
      res = await fetch(`${base}/${encodeURIComponent(title)}/${encodeURIComponent(content)}`);
    } else {
      res = await fetch(webhook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, content, time: new Date().toISOString() })
      });
    }
    return res.ok;
  } catch (err) {
    appendLog('warn', `Webhook 推送失败: ${err.message}`);
    return false;
  }
}
