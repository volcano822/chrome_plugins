/* 调试日志只写浏览器会话。保留完整请求与响应，隐藏可识别的凭据。 */

export const DEBUG_LOG_KEY = 'byok.debugLog';
export const DEBUG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// 按整条记录淘汰，最新一次请求和响应可单独超出预算。
export const DEBUG_BYTE_BUDGET = 1024 * 1024;
export const DEBUG_LEVELS = ['debug', 'info', 'warn', 'error'];
/* 页面侧只允许上报这些动作；后台固定把 module 记成 page。 */
export const PAGE_DEBUG_EVENTS = ['start', 'restore', 'feedback', 'popup', 'selection'];
// 只有本地翻译的 exchange 事件可携带正文。
export const SELECTION_DEBUG_EVENTS = ['open', 'start', 'done', 'error', 'engine', 'retry', 'exchange'];

const FIELD_LIMIT = {
  module: 24,
  event: 32,
  provider: 32,
  model: 64,
  host: 120,
  code: 40
};

const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function cleanToken(value, max, pattern) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return '';
  const compact = text.replace(/[\s\u0000-\u001f\u007f]+/g, '');
  const safe = pattern ? compact.replace(pattern, '') : compact;
  return safe.slice(0, max);
}

function cleanHost(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  try {
    const url = new URL(raw.includes('://') ? raw : 'http://' + raw);
    return url.hostname.slice(0, FIELD_LIMIT.host).toLowerCase();
  } catch {
    return '';
  }
}

function cleanInt(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/* 深度复制请求/响应载荷，保持在 JSON 可表达的范围内；不做长度截断。 */
function cloneValue(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof URLSearchParams !== 'undefined' && value instanceof URLSearchParams) {
    return value.toString();
  }
  if (typeof FormData !== 'undefined' && value instanceof FormData) {
    const form = {};
    for (const [key, item] of value.entries()) {
      form[key] = typeof item === 'string' ? item : { name: item.name, size: item.size, type: item.type };
    }
    return form;
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

const CREDENTIAL = /^(?:key|api[-_]?key|(?:access|refresh|id)[-_]?token|token|authorization|cookie|password|secret|signature|sig|client[-_]?secret)$/i;
const PRIVATE_HEADER = /(?:^|[-_])(?:authorization|auth|cookie2?|token|key|apikey|secret|signature|password)(?:$|[-_])/i;

function headerPairs(headers) {
  if (!headers || typeof headers !== 'object') return [];
  return typeof headers.entries === 'function' ? [...headers.entries()] : Object.entries(headers);
}

// 鉴权头只记录是否存在。普通头保留值，便于核对格式、限流和请求编号。
export function sanitizeHeaders(headers, secrets = []) {
  const pairs = headerPairs(headers).map(([name, value]) => {
    const key = String(name).trim().toLowerCase();
    return [key, PRIVATE_HEADER.test(key) || value === true ? true : scrubText(String(value), secrets)];
  });
  return Object.fromEntries(pairs);
}

function scrubText(text, secrets) {
  for (const value of secrets) text = text.replaceAll(value, '***');
  return text
    .replace(/\bBearer\s+[^\s"',;<>\\]+/gi, '***')
    .replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{6,}/g, '***')
    .replace(/(\b(?:api[-_]?key|access_token|refresh_token|token|authorization|cookie|password|secret|client_secret)\b["']?\s*[:=]\s*["']?)[^"'\s&,}\\]+/gi, '$1***');
}

function scrubPayload(value, secrets) {
  if (typeof value === 'string') return scrubText(value, secrets);
  if (Array.isArray(value)) return value.map(child => scrubPayload(child, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [
      key, CREDENTIAL.test(key) ? '***' : scrubPayload(child, secrets)
    ]));
  }
  return value;
}

// GET 可能通过查询参数传送原文。只改含凭据的参数，保留其余参数的顺序和编码。
function cleanRequestUrl(value, secrets) {
  let url;
  try { url = new URL(String(value)); } catch { return ''; }
  if (url.protocol === 'local:') return 'local://chrome-translator';
  if (!['http:', 'https:'].includes(url.protocol)) return '';
  const base = url.origin + scrubText(url.pathname, secrets);
  if (!url.search) return base;
  const parts = url.search.slice(1).split('&').map(part => {
    const [pair] = new URLSearchParams(part);
    if (!pair) return part;
    const [key, raw] = pair;
    const clean = CREDENTIAL.test(key) ? '***' : scrubText(raw, secrets);
    if (clean === raw) return part;
    return part.split('=', 1)[0] + '=' + encodeURIComponent(clean);
  });
  return base + '?' + parts.join('&');
}

function copyPayload(out, input, secrets) {
  const headers = sanitizeHeaders(input.headers, secrets);
  if (Object.keys(headers).length) out.headers = headers;
  if (input.body !== undefined) out.body = scrubPayload(cloneValue(input.body), secrets);
  return out;
}

function sanitizeRequest(input, secrets) {
  if (!input || typeof input !== 'object') return null;
  const method = cleanToken(input.method || 'GET', 20, /[^a-z]/gi).toUpperCase() || 'GET';
  const url = cleanRequestUrl(input.url, secrets);
  return copyPayload({ method, url }, input, secrets);
}

function sanitizeResponse(input, secrets) {
  if (!input || typeof input !== 'object') return null;
  const out = copyPayload({}, input, secrets);
  const status = cleanInt(input.status, 0, 999);
  if (status !== undefined) out.status = status;
  if (input.error) {
    const error = cleanToken(input.error, 40, /[^a-z0-9_-]/gi).toUpperCase();
    if (error) out.error = error;
  }
  return Object.keys(out).length ? out : null;
}

/** 把任意对象裁成日志字段白名单；没有 module/event 的条目直接丢弃。 */
export function sanitizeDebugEntry(input, now = Date.now()) {
  if (!input || typeof input !== 'object') return null;
  const module = cleanToken(input.module, FIELD_LIMIT.module, /[^a-z0-9_-]/gi).toLowerCase();
  const event = cleanToken(input.event, FIELD_LIMIT.event, /[^a-z0-9_-]/gi).toLowerCase();
  if (!module || !event) return null;

  const out = {
    at: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
    level: DEBUG_LEVELS.includes(input.level) ? input.level : 'info',
    module,
    event
  };

  const ms = cleanInt(input.ms, 0, 3600000);
  if (ms !== undefined) out.ms = ms;
  const batches = cleanInt(input.batches, 0, 1000);
  if (batches !== undefined) out.batches = batches;
  const chars = cleanInt(input.chars, 0, 2000000);
  if (chars !== undefined) out.chars = chars;

  const mode = cleanToken(input.mode, 12, /[^a-z]/gi).toLowerCase();
  if (mode) out.mode = mode;
  const engine = cleanToken(input.engine, FIELD_LIMIT.provider, /[^a-z0-9._-]/gi);
  if (engine) out.engine = engine;

  const provider = cleanToken(input.provider, FIELD_LIMIT.provider, /[^a-z0-9._-]/gi);
  if (provider) out.provider = provider;
  /* 模型名允许厂商常见的 . / : / @ / + / -，但不允许空格。 */
  const model = cleanToken(input.model, FIELD_LIMIT.model, /[^a-z0-9._:@/+-]/gi);
  if (model) out.model = model;
  const host = cleanHost(input.host);
  if (host) out.host = host;
  const code = cleanToken(input.code, FIELD_LIMIT.code, /[^a-z0-9_]/gi).toUpperCase();
  if (code) out.code = code;

  // 接口可能在错误消息里回显本次请求的凭据。
  const secrets = headerPairs(input.request?.headers)
    .filter(([key, value]) => PRIVATE_HEADER.test(key) && typeof value === 'string')
    .map(([, value]) => value.replace(/^(?:Bearer|Basic)\s+/i, '').trim())
    .filter(value => value && value !== '***');
  const request = sanitizeRequest(input.request, secrets);
  if (request) out.request = request;
  const response = sanitizeResponse(input.response, secrets);
  if (response) out.response = response;

  return out;
}

export function debugEntryBytes(entry) {
  let text = '';
  try {
    text = JSON.stringify(entry) || '';
  } catch {
    text = String(entry || '');
  }
  return encoder ? encoder.encode(text).length : text.length * 2;
}

export function debugLogBytes(entries) {
  if (!Array.isArray(entries)) return 0;
  return entries.reduce((sum, entry) => sum + debugEntryBytes(entry), 0);
}

// 请求结束后还会追加统计事件。即使最新一次响应单独超过预算，也要保留到下次请求。
function trimEntries(entries, budget, now) {
  const cutoff = Number(now) - DEBUG_MAX_AGE_MS;
  const list = entries.filter(entry => entry && entry.at >= cutoff);
  let remaining = budget;
  let start = list.length;
  let newest = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (newest < 0 && (list[i].request || list[i].response)) newest = i;
    const size = debugEntryBytes(list[i]);
    if (size > remaining) {
      if (newest === i) return [list[i]];
      break;
    }
    remaining -= size;
    start = i;
  }
  return list.slice(start);
}

export function appendDebugEntry(list, rawEntry, options = {}) {
  const budget = Number.isFinite(options.budget) ? Math.max(1, Math.floor(options.budget)) : DEBUG_BYTE_BUDGET;
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const entry = sanitizeDebugEntry(rawEntry, now);
  const next = Array.isArray(list) ? list.slice() : [];
  if (!entry) return trimEntries(next, budget, now);
  next.push(entry);
  return trimEntries(next, budget, now);
}

/** 读回存储时再过一遍白名单，并重新执行 7 天 / 1MB 淘汰。 */
export function normalizeDebugLog(list, budget = DEBUG_BYTE_BUDGET, now = Date.now()) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const entry = sanitizeDebugEntry(item, item && item.at);
    if (entry) out.push(entry);
  }
  return trimEntries(out, budget, now);
}

export function formatDebugTime(at) {
  const date = new Date(Number(at) || 0);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatDebugDateTime(at) {
  const date = new Date(Number(at) || 0);
  if (Number.isNaN(date.getTime())) return '---- --:--:--';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatDebugEntry(entry, options = {}) {
  if (!entry || typeof entry !== 'object') return '';
  entry = sanitizeDebugEntry(entry, entry.at);
  if (!entry) return '';
  const stamp = options.withDate ? formatDebugDateTime(entry.at) : formatDebugTime(entry.at);
  const parts = [`[${stamp}]`, String(entry.level || 'info').toUpperCase(), `${entry.module || '-'}/${entry.event || '-'}`];
  if (entry.provider) parts.push('provider=' + entry.provider);
  if (entry.model && entry.model !== entry.provider) parts.push('model=' + entry.model);
  if (entry.host) parts.push('host=' + entry.host);
  if (entry.mode) parts.push('mode=' + entry.mode);
  if (Number.isFinite(entry.chars)) parts.push('chars=' + entry.chars);
  if (entry.engine) parts.push('engine=' + entry.engine);
  if (Number.isFinite(entry.ms)) parts.push('ms=' + entry.ms);
  if (Number.isFinite(entry.batches)) parts.push('batches=' + entry.batches);
  if (entry.code) parts.push('code=' + entry.code);

  const details = payloadLines(entry);
  return [parts.join(' · '), ...details].join('\n  ');
}

function payloadLines({request, response}) {
  const lines = [];
  const addBody = (label, part) => {
    if (part.headers) {
      const pairs = Object.entries(part.headers).map(([key, value]) => [key, value === true ? '***' : value]);
      lines.push(label + ' headers: ' + JSON.stringify(Object.fromEntries(pairs)));
    }
    if ('body' in part) {
      const text = typeof part.body === 'string' ? part.body : JSON.stringify(part.body);
      lines.push(label + ' body: ' + text);
    }
  };
  if (request) {
    lines.push('request: ' + request.method + ' ' + request.url);
    addBody('request', request);
  }
  if (response) {
    if (Number.isFinite(response.status)) lines.push('response status: ' + response.status);
    if (response.error) lines.push('response error: ' + response.error);
    addBody('response', response);
  }
  return lines;
}

// 详情、复制和文件导出使用同一套格式，不给 JSON 字符串再套一层引号。
export function formatDebugPayload(entry) {
  const clean = sanitizeDebugEntry(entry, entry?.at);
  return clean ? payloadLines(clean).join('\n') : '';
}

export function formatDebugLog(entries, options = {}) {
  if (!Array.isArray(entries)) return '';
  return entries.map((entry) => formatDebugEntry(entry, options)).filter(Boolean).join('\n');
}

/** 导出文件名：byok-debug-YYYYMMDD-HHmmss.log（本地时间）。 */
export function buildDebugExportFilename(date = new Date()) {
  const value = date instanceof Date ? date : new Date(Number(date) || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `byok-debug-${value.getFullYear()}${pad(value.getMonth() + 1)}${pad(value.getDate())}-${pad(value.getHours())}${pad(value.getMinutes())}${pad(value.getSeconds())}.log`;
}

/** 导出文本：文件头写导出时间、条数、保留策略，正文保留完整日志字段。 */
export function formatDebugExport(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const exportedAt = Number.isFinite(Number(options.exportedAt)) ? Number(options.exportedAt) : Date.now();
  return [
    'BYOK翻译 调试日志',
    `导出时间：${formatDebugDateTime(exportedAt)}`,
    `条数：${list.length}`,
    '保留策略：最近 7 天 / 预算 1 MB，最新一次请求和响应可超出预算',
    '',
    formatDebugLog(list, { withDate: true })
  ].join('\n');
}

/** 固定窗口限流，用于页面侧上报，避免滚动或异常循环把日志刷满。 */
export function createRateLimiter({ limit = 12, windowMs = 60000 } = {}) {
  const buckets = new Map();
  return function allow(key, now = Date.now()) {
    const id = String(key == null ? '' : key);
    const start = Number(now) || 0;
    const hit = buckets.get(id);
    if (!hit || start - hit.start >= windowMs) {
      buckets.set(id, { start, count: 1 });
      return true;
    }
    if (hit.count >= limit) return false;
    hit.count += 1;
    return true;
  };
}