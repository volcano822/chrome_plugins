/* 发送前替换已识别的敏感值，收到译文后在本机还原。未命中的内容仍会发送。 */

import './sensitive-text.js';
const { byokSensitiveMatches } = globalThis;

/**
 * 对单段文本脱敏。
 * @returns {{ text: string, map: Map<string,string>, count: number }}
 */
export function maskText(input) {
  const source = String(input == null ? '' : input);
  const map = new Map();
  let seq = 0;

  // 跳过原文已有的占位符编号，防止还原时覆盖模板。
  const reserved = new Set(Array.from(source.matchAll(/\{\{\s*([A-Z]+_\d+)\s*\}\}/g), m => m[1]));
  const makeToken = (kind, value) => {
    do { seq += 1; } while (reserved.has(kind + '_' + seq));
    const token = `{{${kind}_${seq}}}`;
    map.set(token, value);
    return token;
  };

  const matches = byokSensitiveMatches(source);
  matches.sort((a, b) => a.maskStart - b.maskStart);

  let out = '';
  let cursor = 0;
  for (const hit of matches) {
    out += source.slice(cursor, hit.maskStart);
    out += makeToken(hit.kind, source.slice(hit.maskStart, hit.maskEnd));
    cursor = hit.maskEnd;
  }
  out += source.slice(cursor);

  return { text: out, map, count: map.size };
}

/** 还原占位符，兼容花括号内的空格。 */
export function restoreText(text, map) {
  const out = String(text == null ? '' : text);
  if (!map || !map.size) return out;
  return out.replace(/\{\{\s*([A-Z]+_\d+)\s*\}\}/g, (raw, name) => map.get('{{' + name + '}}') ?? raw);
}

/**
 * 批量脱敏。
 * @returns {{ items: Array<{id,text,map}>, count: number }}
 */
export function maskItems(items) {
  let count = 0;
  const masked = items.map((item) => {
    const res = maskText(item.text);
    count += res.count;
    return { id: item.id, text: res.text, map: res.map };
  });
  return { items: masked, count };
}

/**
 * 检查脱敏后的文本。返回的样本可能含敏感值。
 * @returns {Array<{kind:string, sample:string}>}
 */
export function findResidualSecrets(text) {
  const source = String(text == null ? '' : text);
  return byokSensitiveMatches(source,true).map(({ kind, fullStart, fullEnd }) => ({
    kind,
    sample: source.slice(fullStart, Math.min(fullEnd, fullStart + 20))
  }));
}

/** 隐藏错误消息中可识别的密钥和访问令牌。 */
export function redact(input) {
  return String(input == null ? '' : input)
    .replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{6,}/g, 'sk-***')
    .replace(/\bAKIA[0-9A-Z]{8,}\b/g, 'AKIA***')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{6,}\b/g, 'gh***')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/([?&](?:key|api_key|apikey|token|access_token)=)[^&\s]+/gi, '$1***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}
