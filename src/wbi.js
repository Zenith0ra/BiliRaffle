import crypto from 'node:crypto';

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52
];

export function getMixinKey(orig) {
  let result = '';
  for (const idx of MIXIN_KEY_ENC_TAB) {
    if (idx < orig.length) {
      result += orig[idx];
    }
  }
  return result.slice(0, 32);
}

export function extractWbiKey(url) {
  if (!url) return '';
  const filename = url.slice(url.lastIndexOf('/') + 1);
  const dotIdx = filename.indexOf('.');
  return dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
}

export function encWbi(params, imgKey, subKey) {
  const mixinKey = getMixinKey(imgKey + subKey);
  const currTime = Math.round(Date.now() / 1000);
  const chrFilter = /[!'()*]/g;

  const signedParams = {
    ...params,
    wts: currTime
  };

  const query = Object.keys(signedParams)
    .sort()
    .map((key) => {
      const value = String(signedParams[key] ?? '').replace(chrFilter, '');
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join('&');

  const wbiSign = crypto
    .createHash('md5')
    .update(query + mixinKey)
    .digest('hex');

  return `${query}&w_rid=${wbiSign}`;
}
