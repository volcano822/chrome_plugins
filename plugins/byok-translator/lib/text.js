/* 文本筛选、切分与分批。 */

const MIN_CHARS = 2;
const MAX_SINGLE_CHARS = 6000;

export function normalizeText(input) {
  return String(input == null ? '' : input)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, ' ')
    .trim();
}

/** 跳过纯数字、符号和空白。 */
export function isTranslatable(input, minChars = MIN_CHARS) {
  const text = normalizeText(input);
  if (text.length < minChars) return false;
  if (text.length > MAX_SINGLE_CHARS) return false;
  return /[\p{L}]/u.test(text);
}

/** 超长文本优先在标点或空格处切分。 */
export function splitLongText(input, limit = MAX_SINGLE_CHARS) {
  const text = String(input == null ? '' : input);
  if (text.length <= limit) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const cut = Math.max(
      window.lastIndexOf('。'),
      window.lastIndexOf('！'),
      window.lastIndexOf('？'),
      window.lastIndexOf('. '),
      window.lastIndexOf('! '),
      window.lastIndexOf('? '),
      window.lastIndexOf('；'),
      window.lastIndexOf('; '),
      window.lastIndexOf(' ')
    );
    const at = cut > limit * 0.4 ? cut + 1 : limit;
    parts.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  if (rest) parts.push(rest);
  return parts;
}

/** 按字符数和条数分批。超长条目单独成批。 */
export function chunkItems(items, maxChars = 1800, maxItems = 20) {
  const list = Array.isArray(items) ? items : [];
  const limitChars = Math.max(400, Number(maxChars) || 1800);
  const limitItems = Math.max(1, Math.min(50, Number(maxItems) || 20));
  const batches = [];
  let current = [];
  let chars = 0;

  for (const item of list) {
    const len = String(item.text || '').length;
    if (current.length && (chars + len > limitChars || current.length >= limitItems)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars += len;
  }
  if (current.length) batches.push(current);
  return batches;
}

/** 估算输出 token 上限，给长段落留够空间。 */
export function estimateMaxTokens(chars, targetLang) {
  const cjk = /^(zh|ja|ko)/.test(String(targetLang || ''));
  // 为中日韩文字和 JSON 格式预留空间，降低截断风险。
  const perChar = cjk ? 1.8 : 1.2;
  return Math.min(8192, Math.max(512, Math.ceil(chars * perChar) + 256));
}