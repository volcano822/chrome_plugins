/* 三个免密钥渠道共用串行队列。Bing 支持批量，腾讯和火山逐段请求。 */

import './term-tokens.js';

const CLASSIC_IDS = new Set(['bing', 'tencent', 'volcengine']);

const BING_TARGETS = {
  'zh-CN': 'zh-Hans',
  'zh-TW': 'zh-Hant',
  en: 'en',
  ja: 'ja',
  ko: 'ko',
  es: 'es',
  fr: 'fr',
  de: 'de',
  ru: 'ru',
  pt: 'pt',
  ar: 'ar'
};

const TENCENT_TARGETS = {
  'zh-CN': 'zh',
  'zh-TW': 'zh-TW',
  en: 'en',
  ja: 'jp',
  ko: 'kr',
  es: 'es',
  fr: 'fr',
  de: 'de',
  ru: 'ru',
  pt: 'pt',
  ar: 'ar'
};

const VOLC_TARGETS = {
  'zh-CN': 'zh',
  // 火山 CRX 接口对 zh-Hant 会原样返回，用 zh 至少保证输出中文。
  'zh-TW': 'zh',
  en: 'en',
  ja: 'ja',
  ko: 'ko',
  es: 'es',
  fr: 'fr',
  de: 'de',
  ru: 'ru',
  pt: 'pt',
  ar: 'ar'
};

const BING_MAX_CHARS = 1600;
const BING_MAX_ITEMS = 20;
const TENCENT_MAX_CHARS = 1800;
const VOLC_MAX_CHARS = 4500;
// 腾讯公开通道要求的固定客户端标识，来自其网页/小程序请求。
const TENCENT_GUID = 'oqdgX0SIwhvM0TmqzTHghWBvfk22';

// 单次失败不能阻塞后续请求。
let classicQueue = Promise.resolve();
function serialized(task) {
  const run = classicQueue.then(task, task);
  classicQueue = run.catch(() => {});
  return run;
}

export function isClassicProvider(id) {
  return CLASSIC_IDS.has(String(id || ''));
}

export function classicTarget(providerId, targetLang) {
  if (providerId === 'bing') return BING_TARGETS[targetLang] || '';
  if (providerId === 'tencent') return TENCENT_TARGETS[targetLang] || '';
  if (providerId === 'volcengine') return VOLC_TARGETS[targetLang] || '';
  return '';
}

/** 按字符上限切片，优先在换行、句号、问号或空格处断开。 */
export function splitText(text, maxChars = BING_MAX_CHARS) {
  const value = String(text || '');
  const limit = Math.max(1, Number(maxChars) || BING_MAX_CHARS);
  if (value.length <= limit) return value ? [value] : [''];

  const chunks = [];
  let rest = value;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const candidates = [
      window.lastIndexOf('\n'),
      window.lastIndexOf('。'),
      window.lastIndexOf('！'),
      window.lastIndexOf('？'),
      window.lastIndexOf('. '),
      window.lastIndexOf('; '),
      window.lastIndexOf(' ')
    ];
    let cut = Math.max(...candidates);
    if (cut < Math.floor(limit * 0.5)) cut = limit;
    else cut += 1;
    cut = globalThis.byokTermChunkEnd(rest, 0, cut);
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) chunks.push(rest);
  return chunks.length ? chunks : [''];
}

function collectUnits(items, maxChars) {
  const units = [];
  for (const item of items) {
    const text = String(item.text || '');
    if (!text.trim()) continue;
    // 标记会改变长度。按分片占比分摊原文字数，保证整段总数不变。
    const sourceChars = item.sourceChars ?? text.length;
    let offset = 0;
    let charged = 0;
    splitText(text, maxChars).forEach((chunk, index) => {
      offset += chunk.length;
      const total = Math.round(offset * sourceChars / text.length);
      if (chunk) units.push({ id: item.id, index, text: chunk, chars: total - charged });
      charged = total;
    });
  }
  return units;
}

function createStore(items) {
  return new Map(items.map((item) => [item.id, []]));
}

function groupUnits(units, maxCount, maxChars) {
  const groups = [];
  let current = [];
  let chars = 0;
  for (const unit of units) {
    if (
      current.length &&
      (current.length >= maxCount || chars + unit.text.length > maxChars)
    ) {
      groups.push(current);
      current = [];
      chars = 0;
    }
    current.push(unit);
    chars += unit.text.length;
  }
  if (current.length) groups.push(current);
  return groups;
}

function finalize(items, store) {
  return items.filter(item => store.has(item.id)).map((item) => {
    const parts = store.get(item.id);
    return { id: item.id, text: parts.join('\n') };
  });
}

// 某一片失效时丢弃整段（含已返回的部分），其余段按实际发送字符重新核算。
async function allowedUnits(batch, request, store) {
  let group = batch.filter(unit => store.has(unit.id));
  while (group.length) {
    request.signal?.throwIfAborted();
    const chars = group.reduce((sum, unit) => sum + unit.chars, 0);
    const removed = await request.beforeSend(chars, group.map(unit => unit.id));
    if (!removed?.size) break;
    for (const id of removed) store.delete(id);
    const next = group.filter(unit => store.has(unit.id));
    if (next.length === group.length) throw new Error('无法确认待翻译的段落');
    group = next;
  }
  return group;
}

async function fetchJson(url, init, { timeoutMs, onExchange, createLogger, signal }) {
  signal?.throwIfAborted();
  const logExchange = createLogger?.() ?? onExchange;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs || 45000));
  const request = {
    method: (init && init.method) || 'GET',
    url,
    headers: (init && init.headers) || {},
    body: init && init.body
  };
  let reported = false;
  const report = (response, code) => {
    reported = true;
    if (typeof logExchange !== 'function') return;
    try {
      logExchange({ request, response, code });
    } catch {
      /* 调试回调失败不影响翻译请求 */
    }
  };
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer'
    });
    signal?.throwIfAborted();
    const raw = await res.text();
    signal?.throwIfAborted();
    report({ status: res.status, headers: res.headers, body: raw }, res.ok ? 'OK' : 'HTTP_' + res.status);
    if (!res.ok) {
      throw new Error(`翻译接口返回 HTTP ${res.status}：${String(raw).slice(0, 160)}`);
    }
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error('翻译接口返回的不是 JSON');
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (!reported) {
      const code = error && error.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK';
      report({ error: code }, code);
    }
    if (error && error.name === 'AbortError') throw new Error('翻译请求超时，请稍后重试');
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    clearTimeout(timer);
  }
}

async function translateBing({ provider, items, targetLang, ...request }) {
  const target = classicTarget('bing', targetLang);
  if (!target) throw new Error('Bing 不支持这个目标语言');

  const units = collectUnits(items, BING_MAX_CHARS);
  const store = createStore(items);
  let requests = 0;

  for (const batch of groupUnits(units, BING_MAX_ITEMS, BING_MAX_CHARS)) {
    const group = await allowedUnits(batch, request, store);
    if (!group.length) continue;
    const url = new URL(provider.baseUrl);
    url.searchParams.set('to', target);
    url.searchParams.set('isEnterpriseClient', 'false');
    const data = await fetchJson(
      url.toString(),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: '*/*' },
        body: JSON.stringify(group.map((unit) => unit.text))
      },
      request
    );
    if (!Array.isArray(data) || data.length !== group.length) {
      throw new Error('Bing 返回的译文数量与请求不一致');
    }
    group.forEach((unit, index) => {
      const entry = data[index] || {};
      const first = Array.isArray(entry.translations) ? entry.translations[0] : null;
      const text = first && typeof first.text === 'string' ? first.text : '';
      if (!text) throw new Error('Bing 没有返回译文');
      store.get(unit.id)[unit.index] = text;
    });
    requests += 1;
  }

  return { items: finalize(items, store), requests };
}

async function translateTencent({ provider, items, targetLang, allowUrlText, ...request }) {
  // 腾讯通过 GET 发送正文，必须先获得用户同意。
  if (!allowUrlText) {
    throw new Error('腾讯翻译只支持把正文放进请求 URL，未获显式允许，已跳过该渠道');
  }
  const target = classicTarget('tencent', targetLang);
  if (!target) throw new Error('腾讯翻译不支持这个目标语言');

  const units = collectUnits(items, TENCENT_MAX_CHARS);
  const store = createStore(items);
  let requests = 0;

  for (const unit of units) {
    if (!(await allowedUnits([unit], request, store)).length) continue;
    const params = new URLSearchParams({
      source: 'auto',
      target,
      sourceText: unit.text,
      platform: 'WeChat_APP',
      candidateLangs: 'en|zh',
      guid: TENCENT_GUID
    });
    const data = await fetchJson(
      `${provider.baseUrl}?${params.toString()}`,
      { method: 'GET', headers: { 'Content-Type': 'application/json' } },
      request
    );
    if (Number(data.errCode) !== 0) {
      throw new Error(`腾讯翻译失败：${data.errMsg || `错误码 ${data.errCode}`}`);
    }
    if (typeof data.targetText !== 'string' || !data.targetText) {
      throw new Error('腾讯翻译没有返回译文');
    }
    store.get(unit.id)[unit.index] = data.targetText;
    requests += 1;
  }

  return { items: finalize(items, store), requests };
}

async function translateVolc({ provider, items, targetLang, ...request }) {
  const target = classicTarget('volcengine', targetLang);
  if (!target) throw new Error('火山翻译不支持这个目标语言');

  const units = collectUnits(items, VOLC_MAX_CHARS);
  const store = createStore(items);
  let requests = 0;

  for (const unit of units) {
    if (!(await allowedUnits([unit], request, store)).length) continue;
    const data = await fetchJson(
      provider.baseUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source_language: 'auto',
          target_language: target,
          text: unit.text
        })
      },
      request
    );
    const status = data && data.base_resp ? Number(data.base_resp.status_code) : 0;
    if (status !== 0) {
      throw new Error(
        `火山翻译失败：${(data.base_resp && data.base_resp.status_message) || `状态码 ${status}`}`
      );
    }
    if (typeof data.translation !== 'string' || !data.translation) {
      throw new Error('火山翻译没有返回译文');
    }
    store.get(unit.id)[unit.index] = data.translation;
    requests += 1;
  }

  return { items: finalize(items, store), requests };
}

export async function translateClassic(options) {
  const { provider, signal } = options;
  const started = Date.now();
  let totalChars = 0;
  const guarded = { ...options, beforeSend: async (chars, ids) => {
    const removed = await options.beforeSend?.(chars, ids);
    if (!removed?.size) totalChars += chars;
    return removed;
  }};
  if (!isClassicProvider(provider.id)) {
    throw new Error(`未知的传统翻译提供商：${provider.id}`);
  }

  const result = await serialized(() => {
    signal?.throwIfAborted();
    if (provider.id === 'bing') return translateBing(guarded);
    if (provider.id === 'tencent') return translateTencent(guarded);
    return translateVolc(guarded);
  });
  signal?.throwIfAborted();

  const elapsedMs = Date.now() - started;
  return {
    items: result.items,
    requests: result.requests,
    chars: totalChars,
    meta: {
      provider: provider.label,
      providerId: provider.id,
      model: '标准翻译',
      host: new URL(provider.baseUrl).host,
      masked: 0,
      requests: result.requests,
      elapsedMs
    }
  };
}
