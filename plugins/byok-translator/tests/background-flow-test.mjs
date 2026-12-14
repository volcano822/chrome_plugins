/* 后台流程回归：用最小 chrome 桩加载 background.js，验证
 * 1) 分批重译只重发缺失段落，已成功段落保留；
 * 2) 单条原始批次的请求数有上限；
 * 3) session 恢复 run 记录时校验 30 分钟 TTL；
 * 4) 取消后晚到的响应不会继续解析、也不计入成功。
 * 不启动真实浏览器，只验证后台逻辑分支。 */

import assert from 'node:assert/strict';

const localStore = new Map();
const sessionStore = new Map();
const handlerRef = { fn: null };

// 本组只模拟空库。实际的 IndexedDB CRUD 和重启由临时 Chrome 验证。
globalThis.indexedDB = {
  databases:async()=>[],
  deleteDatabase() {
    const request={};
    queueMicrotask(()=>request.onsuccess());
    return request;
  }
};

function area(map) {
  return {
    async get(key) {
      if (typeof key === 'string') return map.has(key) ? { [key]: map.get(key) } : {};
      if (Array.isArray(key)) {
        const out = {};
        for (const k of key) if (map.has(k)) out[k] = map.get(k);
        return out;
      }
      return Object.fromEntries(map);
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) map.set(k, v);
    },
    async remove(key) {
      for (const k of Array.isArray(key) ? key : [key]) map.delete(k);
    },
    async clear() {
      map.clear();
    },
    async setAccessLevel() {}
  };
}

globalThis.chrome = {
  runtime: {
    id: 'testextid',
    onMessage: { addListener: (fn) => { handlerRef.fn = fn; } },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    openOptionsPage() {},
    getURL: (p) => 'chrome-extension://testextid/' + p
  },
  storage: {
    local: area(localStore),
    session: area(sessionStore),
    onChanged: { addListener() {} }
  },
  tabs: {
    onRemoved: { addListener(fn) { handlerRef.removed = fn; } },
    query: async () => [],
    sendMessage: async (_,msg) => ({ ok: true, approvedIds:msg.segmentIds }),
    create: async () => ({})
  },
  scripting: {
    insertCSS: async () => {},
    executeScript: async () => {},
    registerContentScripts: async () => {},
    unregisterContentScripts: async () => {},
    getRegisteredContentScripts: async () => []
  },
  permissions: { contains: async () => true, request: async () => true },
  contextMenus: { removeAll: async () => {}, create() {}, onClicked: { addListener() {} } },
  sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
  commands: { onCommand: { addListener() {} } },
  action: { openPopup: async () => {} },
  windows: { getCurrent: async () => ({ id: 1 }) }
};

const { normalizeSettings, DEFAULT_SETTINGS } = await import('../lib/settings.js');
await import('../background.js');

function call(msg, tabId = 7, documentId = 'doc-current') {
  const sender = {
    id: 'testextid',
    documentId,
    tab: { id: tabId, url: 'https://example.com/article' },
    url: 'https://example.com/article'
  };
  return new Promise((resolve) => {
    handlerRef.fn(msg, sender, resolve);
  });
}

function callPage(msg) {
  const sender = { id: 'testextid', url: 'chrome-extension://testextid/options.html' };
  return new Promise((resolve) => {
    handlerRef.fn(msg, sender, resolve);
  });
}

function chatResponse(contentObject, finish = 'stop') {
  return {
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(contentObject) }, finish_reason: finish }]
      })
  };
}

/* ---------------- 公共准备：云端设置 + 密钥 ---------------- */
const settings = normalizeSettings({
  ...DEFAULT_SETTINGS,
  provider: 'deepseek',
  model: 'deepseek-chat',
  masking: true,
  maxCharsPerRequest: 400
});
localStore.set('byok.settings', settings);
localStore.set('byok.keys', {
  [`deepseek@${new URL(settings.baseUrl).origin}`]: 'sk-test-key'
});

let passed = 0;
let failed = 0;
async function test(name, fn) {
  const originalLog = console.log;
  try {
    await fn();
    passed += 1;
    originalLog(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error(error.stack || error);
  } finally {
    console.log = originalLog;
  }
}

console.log('background');

await test('漏段只重发缺失部分，已成功段落不重复发送', async () => {
  const begin = await call({ type: 'byok:begin-run' });
  assert.equal(begin.ok, true, begin.error);

  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const payload = JSON.parse(body.messages[body.messages.length - 1].content);
    const keys = Object.keys(payload);
    calls.push({ keys, texts: Object.values(payload) });
    if (calls.length === 1) {
      // 第一次只返回第一段，模拟模型漏段
      return chatResponse({ [keys[0]]: '第一段译文' });
    }
    const out = {};
    keys.forEach((key, index) => { out[key] = `重试译文${calls.length}_${index}`; });
    return chatResponse(out);
  };

  try {
    const res = await call({
      type: 'byok:translate',
      runToken: begin.runToken,
      targetLang: 'zh-CN',
      items: [
        { id: 'a', text: 'First paragraph.' },
        { id: 'b', text: 'Second paragraph.' },
        { id: 'c', text: 'Third paragraph.' }
      ]
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.items.length, 3);
    assert.equal(res.items[0].text, '第一段译文');
    // 首轮 3 段，之后只重发缺失的 2 段（拆成两次单段请求）
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].keys, ['t1', 't2', 't3']);
    assert.deepEqual(calls[1].keys, ['t1']);
    assert.deepEqual(calls[2].keys, ['t1']);
    assert.equal(calls[1].texts.includes('First paragraph.'), false, '已成功段落不应重发');
    assert.equal(calls[2].texts.includes('First paragraph.'), false, '已成功段落不应重发');
    assert.equal(res.meta.requests, 3);
  } finally {
    globalThis.fetch = original;
  }
});

await test('模型一直漏段时请求数受预算限制并保留已得译文', async () => {
  const begin = await call({ type: 'byok:begin-run' });
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    const payload = JSON.parse(body.messages[body.messages.length - 1].content);
    const keys = Object.keys(payload);
    return chatResponse({ [keys[0]]: `译文${calls}` });
  };

  try {
    const items = Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, text: `Paragraph ${i}.` }));
    const res = await call({ type: 'byok:translate', runToken: begin.runToken, targetLang: 'zh-CN', items });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.meta.incomplete, true);
    assert.ok(res.items.length >= 1);
    assert.ok(calls <= 18, `请求数应受预算限制，实际 ${calls}`);
  } finally {
    globalThis.fetch = original;
  }
});

await test('session 里的 run 记录超过 30 分钟即失效并清理', async () => {
  sessionStore.set('byok.run.9', {
    token: 'stale-token',
    settings,
    at: Date.now() - 31 * 60 * 1000
  });
  const res = await call(
    { type: 'byok:translate', runToken: 'stale-token', targetLang: 'zh-CN', items: [{ id: 'a', text: 'Hi.' }] },
    9
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, 'RUN_EXPIRED');
  assert.equal(sessionStore.has('byok.run.9'), false, '过期记录应被清理');
});

await test('取消后晚到的响应不再解析、不计为成功', async () => {
  const begin = await call({ type: 'byok:begin-run' });
  const statsBefore = localStore.get('byok.stats') || { requests: 0, chars: 0, errors: 0 };
  const original = globalThis.fetch;
  globalThis.fetch = (url, init) =>
    new Promise((resolve) => {
      setTimeout(async () => {
        await call({ type: 'byok:cancel', runToken: begin.runToken });
        // 响应在取消之后才到
        resolve(chatResponse({ t1: '迟到的译文' }));
      }, 10);
    });

  try {
    const res = await call({
      type: 'byok:translate',
      runToken: begin.runToken,
      targetLang: 'zh-CN',
      items: [{ id: 'a', text: 'Late response.' }]
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'CANCELLED');
    const statsAfter = localStore.get('byok.stats') || { requests: 0, chars: 0, errors: 0 };
    assert.equal(statsAfter.requests, statsBefore.requests, '取消不应增加成功请求数');
  } finally {
    globalThis.fetch = original;
  }
});

await test('反馈入口只打开扩展页面，避免在网页内收集输入', async () => {
  const opened = [];
  const sent = [];
  chrome.tabs.create = async (opts) => { opened.push(opts.url); };
  chrome.tabs.sendMessage = async (_id, message) => { sent.push(message.type); };
  const res = await call({ type: 'byok:open-feedback' });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(opened, [chrome.runtime.getURL('options.html#feedback')]);
  assert.equal(sent.includes('byok:feedback-open'), false);
});

await test('调试日志记录完整请求/响应、鉴权头不含值，关闭即清空', async () => {
  const printed = [];
  const echoes = [];
  console.log = (...args) => printed.push(args);
  chrome.tabs.sendMessage = async (tabId, message) => {
    if (message.type === 'byok:verify-document') return {ok:true,approvedIds:message.segmentIds};
    echoes.push({ tabId, message });
    return { ok: true };
  };
  const saved = await callPage({ type: 'byok:save-settings', patch: { debug: true, onlineDictionary: true } });
  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.settings.debug, true);

  const localExchange = await call({
    type: 'byok:debug-selection',
    debugSession: (await call({type:'byok:debug-session'})).id,
    event: 'exchange',
    mode: 'plain',
    chars: 5,
    engine: 'local',
    provider: 'local',
    ms: 12,
    request: {
      method: 'LOCAL',
      url: 'local://chrome-translator',
      body: { text: 'Hello', sourceLang: 'en', targetLang: 'zh', chunks: ['Hello'] }
    },
    response: { status: 200, body: '你好' }
  });
  assert.equal(localExchange.ok, true, localExchange.error);
  assert.equal(localExchange.enabled, true);

  const cancelRun = await call({ type: 'byok:begin-run' });
  assert.equal(cancelRun.ok, true, cancelRun.error);
  await call({ type: 'byok:cancel', runToken: cancelRun.runToken });

  sessionStore.set('byok.run.11', {
    token: 'stale-debug-token',
    settings,
    at: Date.now() - 31 * 60 * 1000
  });
  const stale = await call(
    { type: 'byok:translate', runToken: 'stale-debug-token', targetLang: 'zh-CN', items: [{ id: 'a', text: 'Hi.' }] },
    11
  );
  assert.equal(stale.code, 'RUN_EXPIRED');

  const begin = await call({ type: 'byok:begin-run' });
  assert.equal(begin.ok, true, begin.error);

  const original = globalThis.fetch;
  globalThis.fetch = async () => ({...chatResponse({ t1: '测试译文' }), headers:new Headers({'X-Trace':'req-one'})});
  try {
    const res = await call({
      type: 'byok:translate',
      runToken: begin.runToken,
      targetLang: 'zh-CN',
      items: [{ id: 'a', text: 'Paragraph with 页面正文 and 原文.' }]
    });
    assert.equal(res.ok, true, res.error);
  } finally {
    globalThis.fetch = original;
  }

  // 页面侧只能上报固定事件名；多带的 text 会被白名单丢掉。
  const report = await call({ type: 'byok:debug', event: 'start', text: '不应出现' });
  assert.equal(report.ok, true, report.error);

  // 词典 404：日志仅保留在扩展内，不将完整请求/响应发回网页。
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    status: 404,
    ok: false,
    text: async () => '{"title":"No Definitions Found","message":"not found"}'
  });
  try {
    const dict = await call({ type: 'byok:word-data', word: 'zzzzzz' });
    assert.equal(dict.ok, false);
    assert.equal(dict.code, 'NOT_FOUND');
    assert.equal(dict.debugEnabled, true);
    assert.equal(dict.debug, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }

  globalThis.fetch = async () => ({
    status: 500,
    ok: false,
    text: async () => '{"error":"dictionary exploded"}'
  });
  try {
    const dictError = await call({ type: 'byok:word-data', word: 'zzzzzy' });
    assert.equal(dictError.ok, false);
    assert.equal(dictError.code, 'DICT_NETWORK');
  } finally {
    globalThis.fetch = originalFetch;
  }

  const log = await callPage({ type: 'byok:get-debug-log' });
  assert.equal(log.ok, true, log.error);
  assert.equal(log.enabled, true);
  assert.ok(log.entries.length >= 3, '至少应有 run/begin、batch、run/done');
  assert.equal(log.entries.some((entry) => entry.module === 'page' && entry.event === 'start'), true);
  assert.equal(log.entries.some((entry) => entry.module === 'run' && entry.event === 'cancel'), true);
  assert.equal(log.entries.some((entry) => entry.module === 'ttl' && entry.event === 'expired'), true);
  const local = log.entries.find((entry) => entry.module === 'selection' && entry.event === 'exchange');
  assert.ok(local, '启用调试时记录本地划词输入输出');
  assert.equal(local.engine, 'local');
  assert.equal(local.chars, 5);
  assert.deepEqual(local.request.body, {text:'Hello',sourceLang:'en',targetLang:'zh',chunks:['Hello']});
  assert.equal(local.response.body, '你好');
  assert.equal(JSON.stringify(printed).includes('你好'),false);
  const dictEntry = log.entries.find((entry) => entry.module === 'dictionary' && entry.event === 'exchange');
  assert.ok(dictEntry, '应存储词典 exchange');
  assert.equal(dictEntry.response.status, 404);
  assert.match(dictEntry.response.body, /No Definitions Found/);
  const dictError = log.entries.find(
    (entry) => entry.module === 'dictionary' && entry.response && entry.response.status === 500
  );
  assert.ok(dictError, '非 2xx 词典响应也要保留');
  assert.match(dictError.response.body, /dictionary exploded/);
  const allowed = new Set([
    'at', 'level', 'module', 'event', 'ms', 'batches', 'chars', 'mode', 'engine',
    'provider', 'model', 'host', 'code', 'request', 'response'
  ]);
  for (const entry of log.entries) {
    for (const key of Object.keys(entry)) {
      assert.equal(allowed.has(key), true, `不应出现字段 ${key}`);
    }
  }
  const exchange = log.entries.find(
    (entry) => entry.module === 'provider' && entry.event === 'exchange' && entry.response && entry.response.status === 200
  );
  assert.ok(exchange, '应记录 provider/exchange');
  assert.equal(exchange.request.method, 'POST');
  assert.match(exchange.request.url, /\/chat\/completions$/);
  const sentBody = JSON.parse(exchange.request.body);
  assert.equal(sentBody.model, settings.model);
  assert.equal(sentBody.temperature, 0.2);
  assert.ok(sentBody.max_tokens > 0, '请求体应保留 max_tokens');
  assert.match(JSON.stringify(sentBody.messages), /Paragraph with 页面正文/);
  assert.equal(exchange.request.headers.authorization, true, '只记录 Authorization 头存在');
  assert.equal(exchange.response.headers['x-trace'],'req-one');
  assert.equal(exchange.response.body.includes('测试译文'), true, '完整响应体应包含译文');

  /* 后台控制台只输出摘要，不向网页广播请求或响应。 */
  const providerPrint = printed.find((args) => args[1] && args[1].module === 'provider' && args[1].event === 'exchange');
  assert.ok(providerPrint, '开启时后台 console 应收到 provider exchange');
  assert.equal(providerPrint[1].request, undefined);
  assert.equal(providerPrint[1].response, undefined);
  assert.equal(JSON.stringify(printed).includes('Bearer'), false);
  assert.equal(printed.some((args) => args[1] && args[1].module === 'selection'), false);
  assert.equal(printed.some((args) => args[1] && args[1].module === 'dictionary'), true);
  assert.equal(echoes.some(({ message }) => message.type === 'byok:debug-echo'), false);

  const dump = JSON.stringify(log.entries);
  assert.equal(dump.includes('Bearer'), false, '不得记录 Authorization 值');
  assert.equal(dump.includes('sk-test-key'), false, '不得记录 API Key');
  assert.equal(dump.includes('不应出现'), false, '页面上报的额外字段必须丢弃');

  const off = await callPage({ type: 'byok:save-settings', patch: { debug: false } });
  assert.equal(off.settings.debug, false);
  const printedAfterOff = printed.length;
  const echoesAfterOff = echoes.length;
  const ignored = await call({
    type: 'byok:debug-selection',
    event: 'open',
    mode: 'plain',
    chars: 5,
    engine: 'local',
    provider: 'local'
  });
  assert.equal(ignored.enabled, false);
  assert.equal(printed.length, printedAfterOff, '关闭开发者模式后 console 不应再输出');
  assert.equal(echoes.length, echoesAfterOff, '关闭开发者模式后不应再向页面镜像');
  globalThis.fetch = async () => ({
    status: 404,
    ok: false,
    text: async () => '{"title":"No Definitions Found"}'
  });
  try {
    const dictOff = await call({ type: 'byok:word-data', word: 'zzzzzz' });
    assert.equal(dictOff.debugEnabled, false, '关闭后词典结果应带 false，供页面停止打印');
    assert.equal(dictOff.debug, undefined);
    assert.equal(echoes.length, echoesAfterOff, '关闭后词典请求也不应镜像到页面');
  } finally {
    globalThis.fetch = originalFetch;
  }
  const empty = await callPage({ type: 'byok:get-debug-log' });
  assert.equal(empty.ok, true);
  assert.equal(empty.entries.length, 0, '关闭调试后应清空日志');
});

const translatePage = (runToken, text, tabId = 7) => call({
  type: 'byok:translate', runToken, items: [{ id: 'p', text }], targetLang: 'zh-CN'
}, tabId);

function fakeBing() {
  return { ok: true, status: 200, text: async () => JSON.stringify([{ translations: [{ text: '译' }] }]) };
}

async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

for (const op of ['cancel', 'stop', 'clear-all', 'close-tab', 'change-provider']) {
  await test('传统渠道在首片期间 ' + op + ' 后停止，晚到请求不回写', async () => {
    const tabId = 42;
    const sent = [];
    chrome.tabs.sendMessage = async (id, message) => { if (id === tabId) sent.push(message.type); return {ok:true,approvedIds:message.segmentIds}; };
    localStore.set('byok.settings', normalizeSettings({ provider: 'bing' }));
    localStore.delete('byok.stats');
    const { runToken } = await call({ type: 'byok:begin-run' }, tabId);
    let hits = 0;
    await withFetch(async (_url, init) => {
      hits += 1;
      if (hits === 1) {
        if (op === 'close-tab') handlerRef.removed(tabId);
        else if (op === 'cancel') assert.equal((await call({ type: 'byok:cancel', runToken }, tabId)).ok, true);
        else if (op === 'stop') assert.equal((await callPage({ type: 'byok:toggle', action: 'stop', tabId })).ok, true);
        else if (op === 'clear-all') assert.equal((await callPage({ type: 'byok:clear-all' })).ok, true);
        else assert.equal((await callPage({ type: 'byok:save-settings', patch: { provider: 'local' } })).ok, true);
        assert.equal(init.signal.aborted, true);
      }
      return fakeBing();
    }, async () => {
      const first = await translatePage(runToken, 'x'.repeat(1800), tabId);
      assert.equal(first.code, 'CANCELLED', first.error);
      assert.equal((await translatePage(runToken, 'No further input', tabId)).code, 'RUN_EXPIRED');
      assert.equal(hits, 1);
      assert.equal(localStore.has('byok.stats'), false);
      assert.equal(sessionStore.has('byok.run.42'), false);
      if (op === 'stop') assert.ok(sent.includes('byok:stop'));
      if (op === 'clear-all' || op === 'change-provider') {
        assert.ok(sent.includes('byok:stop'));
        assert.ok(sent.includes('byok:reset-selection'));
      }
      if (op === 'clear-all') {
        const state = await callPage({ type: 'byok:get-state' });
        assert.equal(state.log.length, 0);
      }
    });
  });
}

await test('清空时等待未落盘密钥，阻止并发反馈写回', async () => {
  const originalSet = chrome.storage.local.set;
  let release;
  let started;
  const blocked = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  chrome.storage.local.set = async (data) => {
    if (data['byok.keys']) {
      started();
      await blocked;
    }
    return originalSet(data);
  };
  try {
    const save = callPage({ type: 'byok:save-key', provider: 'deepseek', baseUrl: settings.baseUrl, key: 'key-never-restored' });
    await ready;
    const clear = callPage({ type: 'byok:clear-all' });
    const feedback = await call({ type: 'byok:word-feedback', word: 'hidden', vote: 'up' });
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    await save;
    assert.equal((await clear).ok, true);
    assert.equal(localStore.size, 0);
    assert.equal(sessionStore.size, 0);
    assert.equal(feedback.code, 'CANCELLED');
  } finally {
    release();
    chrome.storage.local.set = originalSet;
  }
});

await test('撤销腾讯 URL 授权立即使内存及 session 的旧任务失效', async () => {
  const prev = normalizeSettings({ provider: 'tencent', tencentUrlText: true });
  localStore.set('byok.settings', prev);
  const begin = await call({ type: 'byok:begin-run' });
  sessionStore.set('byok.run.81', { token: 'other', settings: prev, at: Date.now() });
  await callPage({ type: 'byok:save-settings', patch: { tencentUrlText: false } });
  let hits = 0;
  await withFetch(async () => { hits += 1; return fakeBing(); }, async () => {
    assert.equal((await translatePage(begin.runToken, 'Later')).code, 'RUN_EXPIRED');
    assert.equal((await translatePage('other', 'Later', 81)).code, 'RUN_EXPIRED');
    assert.equal(hits, 0);
  });
});

await test('后台强制联网词典、划词语境和选区长度授权，拒绝过期引擎', async () => {
  localStore.set('byok.settings', normalizeSettings({ provider: 'local' }));
  const quick = { type: 'byok:translate-quick', provider: 'bing', defaultProvider: 'local',
    engineBaseUrl: '', selectionId: 'sel', items: [{ id: 'ctx', text: 'Not selected.' }] };
  let hits = 0;
  await withFetch(async () => { hits += 1; return fakeBing(); }, async () => {
    assert.equal((await call({ type: 'byok:word-data', word: 'Test', selectionId: 'q' })).code, 'DICTIONARY_DISABLED');
    assert.equal((await call(quick)).code, 'CONTEXT_DISABLED');
    for (const provider of ['ollama', 'lmstudio', 'custom', 'unknown']) {
      const blocked = await call({ ...quick, provider, items: [{ id: 'selection', text: 'Private' }] });
      assert.ok(['BAD_ENGINE', 'ENGINE_UNAVAILABLE'].includes(blocked.code));
    }
    assert.equal((await call({ ...quick, defaultProvider: 'deepseek' })).code, 'RUN_EXPIRED');
    assert.equal((await call({ ...quick, items: [{ id: 'selection', text: 'a'.repeat(5001) }] })).code, 'TOO_LARGE');
    assert.equal(hits, 0);
    assert.equal((await call({ ...quick, items: [{ id: 'selection', text: 'Accepted' }] })).ok, true);
    assert.equal(hits, 1);
  });
});

await test('关闭划词卡片取消词典候选与临时翻译，不干扰整页任务', async () => {
  const current = normalizeSettings({ provider: 'bing', onlineDictionary: true });
  localStore.set('byok.settings', current);
  const begin = await call({ type: 'byok:begin-run' });
  let hits = 0;
  await withFetch(async (url, init) => {
    hits += 1;
    if (hits <= 2) {
      const cancel = await call({ type: 'byok:cancel-selection', selectionId: 'card-' + hits });
      assert.equal(cancel.ok, true);
      assert.equal(init.signal.aborted, true);
    }
    return fakeBing();
  }, async () => {
    const dict = await call({ type: 'byok:word-data', word: 'delivers', selectionId: 'card-1' });
    assert.equal(dict.code, 'CANCELLED');
    const quick = await call({ type: 'byok:translate-quick', provider: 'bing', defaultProvider: 'bing',
      engineBaseUrl: current.baseUrl, selectionId: 'card-2', items: [{ id: 'selection', text: 'A'.repeat(1800) }] });
    assert.equal(quick.code, 'CANCELLED');
    assert.equal((await translatePage(begin.runToken, 'Still active.')).ok, true);
    assert.equal(hits, 3);
  });
});

await test('后台原子预扣单页字符，含并发与 session 恢复', async () => {
  const current = normalizeSettings({ provider: 'bing', pageCharBudget: 5000 });
  localStore.set('byok.settings', current);
  const begin = await call({ type: 'byok:begin-run' });
  let total = 0;
  await withFetch(async (url, init) => {
    total += JSON.parse(init.body).join('').length;
    return fakeBing();
  }, async () => {
    const replies = await Promise.all(Array.from({ length: 6 }, () => translatePage(begin.runToken, 'a'.repeat(1400))));
    assert.equal(replies.filter(r => r.ok).length, 3);
    assert.equal(replies.filter(r => r.code === 'PAGE_BUDGET').length, 3);
    assert.equal(total, 4200);
    const saved = sessionStore.get('byok.run.7');
    sessionStore.set('byok.run.77', { ...saved });
    assert.equal((await translatePage(begin.runToken, 'b'.repeat(801), 77)).code, 'PAGE_BUDGET');
    assert.equal(total, 4200);
  });
});

await test('AI 请求重试计入单页预算，超过限额不再发包', async () => {
  const current = normalizeSettings({ ...settings, pageCharBudget: 5000, maxCharsPerRequest: 4000 });
  localStore.set('byok.settings', current);
  localStore.set('byok.keys', { [`deepseek@${new URL(current.baseUrl).origin}`]: 'sk-test-key' });
  const begin = await call({ type: 'byok:begin-run' });
  let hits = 0;
  await withFetch(async () => {
    hits += 1;
    return { ok: false, status: 400, text: async () => '' };
  }, async () => {
    assert.equal((await translatePage(begin.runToken, 'a'.repeat(3000))).code, 'PAGE_BUDGET');
    assert.equal(hits, 1);
  });
});

await test('测试连接拒绝非本机模型地址、空样本，腾讯尊重显式授权', async () => {
  let hits = 0;
  await withFetch(async url => {
    hits += 1;
    if (url.includes('wxapp.translator.qq.com')) return { ok: true, status: 200,
      text: async () => JSON.stringify({ errCode: 0, targetText: '译文' }) };
    return chatResponse({});
  }, async () => {
    const bad = await callPage({ type: 'byok:test', provider: 'ollama', baseUrl: 'https://example.invalid/v1', model: 'demo' });
    assert.equal(bad.code, 'BAD_BASE_URL');
    assert.equal(hits, 0);
    const empty = await callPage({ type: 'byok:test', provider: 'deepseek', baseUrl: settings.baseUrl, model: settings.model });
    assert.equal(empty.ok, false);
    localStore.set('byok.settings', normalizeSettings({ provider: 'tencent', tencentUrlText: true }));
    const tx = await callPage({ type: 'byok:test', provider: 'tencent' });
    assert.equal(tx.ok, true, tx.error);
    assert.equal(tx.sample, '译文');
    assert.equal(hits, 2);
  });
});

await test('测试翻译保留腾讯 GET 原文及完整错误响应，不向网页发送详情', async () => {
  const save = patch => callPage({type:'byok:save-settings',patch});
  await save({provider:'tencent',tencentUrlText:true,debug:true});
  const raw = JSON.stringify({message: 'HTTP error ' + 'a'.repeat(512) + ' 末尾'});
  let actualUrl;
  try {
    await withFetch(async url => {
      actualUrl = url;
      return {ok:false,status:403,headers:new Headers({'X-Request-ID':'classic-test'}),text:async()=>raw};
    }, async () => {
      const res = await callPage({type:'byok:test',provider:'tencent'});
      assert.equal(res.ok,false);
    });
    const {entries} = await callPage({type:'byok:get-debug-log'});
    const entry = entries.find(e=>e.provider==='tencent' && e.event==='exchange');
    assert.ok(entry);
    assert.equal(entry.request.url,actualUrl);
    assert.equal(new URL(actualUrl).searchParams.get('sourceText'),'Hello, this is a connection test.');
    assert.equal(entry.response.status,403);
    assert.equal(entry.response.headers['x-request-id'],'classic-test');
    assert.equal(entry.response.body,raw);
    assert.equal((await call({type:'byok:get-debug-log'})).ok,false);
  } finally { await save({debug:false}); }
});

await test('整页本地日志仅接受当前轮次的翻译字段，关闭后清空并忽略迟到的消息', async () => {
  await callPage({type:'byok:save-settings',patch:{provider:'local',debug:true}});
  const {runToken} = await call({type:'byok:begin-run'});
  const debugSession = (await call({type:'byok:debug-session'})).id;
  const msg = {type:'byok:debug-local',debugSession,runToken,sourceLang:'en',targetLang:'zh',
    text:'Local only',result:'本机译文',url:'https://ignored.invalid',arbitrary:'should never log'};
  await call({...msg,runToken:'not-current',text:'discard stale text'});
  await call(msg);
  const {entries} = await callPage({type:'byok:get-debug-log'});
  const entry = entries.find(e=>e.module==='page' && e.event==='exchange');
  assert.equal(entry?.request.body.text,'Local only');
  assert.equal(entry.response.body,'本机译文');
  assert.doesNotMatch(JSON.stringify(entries), /discard stale|ignored.invalid|should never log/);
  await callPage({type:'byok:save-settings',patch:{debug:false}});
  await call(msg);
  assert.deepEqual((await callPage({type:'byok:get-debug-log'})).entries,[]);
});

await test('会话存储写入失败时提示日志不完整，清空后重置提示', async () => {
  await callPage({type:'byok:save-settings',patch:{provider:'local',debug:true}});
  const {runToken}=await call({type:'byok:begin-run'});
  const set=chrome.storage.session.set;
  chrome.storage.session.set=async values=>{
    if (values['byok.debugLog']?.some(e=>e.request)) throw new Error('storage limit');
    return set(values);
  };
  try {
    const debugSession = (await call({type:'byok:debug-session'})).id;
    const reply=await call({type:'byok:debug-local',debugSession,runToken,sourceLang:'en',targetLang:'zh',
      text:'Quota test',result:'超限'});
    assert.equal(reply.ok,true);
    const log=await callPage({type:'byok:get-debug-log'});
    assert.equal(log.incomplete,true);
    assert.ok(!JSON.stringify(log).includes('Quota test'));
    await callPage({type:'byok:clear-debug-log'});
    assert.equal((await callPage({type:'byok:get-debug-log'})).incomplete,false);
  } finally {
    chrome.storage.session.set=set;
    await callPage({type:'byok:save-settings',patch:{debug:false}});
  }
});

const debugSettings = patch => callPage({type:'byok:save-settings',patch});
const readLog = () => callPage({type:'byok:get-debug-log'});
const clearLog = () => callPage({type:'byok:clear-debug-log'});

await test('旧设置的任务清理延迟完成，不能恢复已关闭的正文日志', async () => {
  console.log = () => {};
  await debugSettings({...settings,debug:true});
  const query = chrome.tabs.query;
  let release, entered;
  const paused = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { entered = resolve; });
  chrome.tabs.query = async () => {
    chrome.tabs.query = query;
    entered();
    await paused;
    return [];
  };
  try {
    const change = debugSettings({pageCharBudget:90000});
    await ready;
    const disabled = debugSettings({debug:false});
    await Promise.race([disabled,new Promise(resolve => setTimeout(resolve,100))]);
    release();
    assert.ok((await change).ok && (await disabled).ok);
    assert.equal(localStore.get('byok.settings').debug,false);
    const {runToken} = await call({type:'byok:begin-run'});
    await withFetch(async () => chatResponse({t1:'新译文'}), async () => {
      assert.ok((await translatePage(runToken,'After logging stopped')).ok);
    });
    await new Promise(resolve => setTimeout(resolve,0));
    assert.equal((await readLog()).entries.length,0);
    assert.equal(sessionStore.has('byok.debugLog'),false);
    await debugSettings({debug:true});
    assert.doesNotMatch(JSON.stringify(await readLog()),/After logging stopped|新译文/);
  } finally {
    release();
    chrome.tabs.query = query;
    await debugSettings({debug:false});
  }
});

for (const mode of ['开始记录','清空','关闭再开启']) {
  await test('AI 旧请求不能在' + mode + '后写入完整报文',async () => {
    console.log = () => {};
    await debugSettings({...settings,debug:mode !== '开始记录'});
    const {runToken} = await call({type:'byok:begin-run'});
    try {
      await withFetch(async () => {
        if (mode === '清空') await clearLog();
        else {
          if (mode === '关闭再开启') await debugSettings({debug:false});
          await debugSettings({debug:true});
        }
        return chatResponse({t1:'旧译文'});
      }, async () => {
        assert.ok((await translatePage(runToken,'Previous message')).ok);
      });
      const previous = await readLog();
      assert.deepEqual(previous.entries.filter(entry => entry.module !== 'settings').map(entry => entry.event),[]);
      await withFetch(async () => chatResponse({t1:'新译文'}), async () => {
        assert.ok((await translatePage(runToken,'New message')).ok);
      });
      const log = JSON.stringify((await readLog()).entries);
      assert.match(log,/New message/);
      assert.match(log,/新译文/);
      assert.doesNotMatch(log,/Previous message|旧译文/);
    } finally { await debugSettings({debug:false}); }
  });
}

for (const channel of ['传统翻译','测试连接','联网查词']) {
  await test(channel + '的迟到报文不能回填已清空的日志',async () => {
    console.log = () => {};
    await debugSettings({provider:'bing',debug:true,onlineDictionary:true});
    const {runToken} = await call({type:'byok:begin-run'});
    let calls = 0;
    try {
      await withFetch(async () => {
        calls++;
        await clearLog();
        if (channel !== '联网查词') return fakeBing();
        return {status:404,ok:false,text:async () => '{"title":"Missing entry"}'};
      }, async () => {
        if (channel === '联网查词') await call({type:'byok:word-data',word:'zzzzzz'});
        else if (channel === '测试连接') assert.ok((await callPage({type:'byok:test',provider:'bing'})).ok);
        else assert.ok((await translatePage(runToken,'A private sentence')).ok);
      });
      assert.ok(calls > 0);
      assert.deepEqual((await readLog()).entries.map(entry => entry.event),[]);
    } finally { await debugSettings({debug:false}); }
  });
}

await test('清空后本机翻译与划词都拒收上一轮调试的正文',async () => {
  console.log = () => {};
  await debugSettings({provider:'local',debug:true});
  const {runToken} = await call({type:'byok:begin-run'});
  const session = () => call({type:'byok:debug-session'});
  const submit = async (debugSession,text) => {
    const body = {text,sourceLang:'en',targetLang:'zh'};
    await call({type:'byok:debug-local',debugSession,runToken,...body,result:'本地译文'});
    await call({type:'byok:debug-selection',debugSession,event:'exchange',engine:'local',provider:'local',
      request:{body},response:{body:'划词译文'}});
  };
  try {
    const previous = await session();
    assert.ok(previous.ok && previous.id);
    assert.equal((await callPage({type:'byok:debug-session'})).code, 'FORBIDDEN');
    await clearLog();
    await submit(previous.id,'Old local message');
    await submit(undefined,'Missing session');
    await submit((await session()).id,'New local message');
    const log = (await readLog()).entries.filter(entry => entry.request);
    assert.deepEqual(log.map(entry => entry.request.body.text),['New local message','New local message']);
  } finally { await debugSettings({debug:false}); }
});

await test('读取日志时从会话存储实际删除过期内容，保留近期记录', async () => {
  console.log = () => {};
  await debugSettings({debug:true});
  try {
    await readLog();
    sessionStore.set('byok.debugLog',[
      {module:'provider',event:'exchange',at:Date.now()-10*86400000,response:{body:'过期的正文'}},
      {module:'provider',event:'exchange',at:Date.now(),response:{body:'新正文'}}
    ]);
    assert.deepEqual((await readLog()).entries.map(entry=>entry.response.body),['新正文']);
    assert.deepEqual(sessionStore.get('byok.debugLog').map(entry=>entry.response.body),['新正文']);
  } finally { await debugSettings({debug:false}); }
});

await test('过期清理与新报文共用写队列，清理结果不会覆盖新报文', async () => {
  console.log = () => {};
  await debugSettings({provider:'local',debug:true});
  const {runToken} = await call({type:'byok:begin-run'});
  const {id} = await call({type:'byok:debug-session'});
  await readLog();
  sessionStore.set('byok.debugLog',[
    {module:'provider',event:'exchange',at:Date.now()-10*86400000,response:{body:'过期内容'}}
  ]);
  const get = chrome.storage.session.get;
  let release, entered;
  const paused = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { entered = resolve; });
  chrome.storage.session.get = async key => {
    const snapshot = await get(key);
    if (key.includes('byok.debugLog')) {
      chrome.storage.session.get = get;
      entered();
      await paused;
    }
    return snapshot;
  };
  try {
    const reading = readLog();
    await ready;
    await call({type:'byok:debug-local',debugSession:id,runToken,sourceLang:'en',targetLang:'zh',
      text:'New local message',result:'新译文'});
    release();
    assert.deepEqual((await reading).entries,[]);
    await readLog();
    assert.deepEqual(sessionStore.get('byok.debugLog').map(entry=>entry.response.body),['新译文']);
  } finally {
    release();
    chrome.storage.session.get = get;
    await debugSettings({debug:false});
  }
});

await test('关闭时清理失败会停记并报告错误，下次开启前删除残留正文', async () => {
  console.log = () => {};
  await debugSettings({provider:'local',debug:true});
  await readLog();
  sessionStore.set('byok.debugLog',[
    {module:'provider',event:'exchange',at:Date.now(),response:{body:'旧的私密内容'}}
  ]);
  const remove = chrome.storage.session.remove;
  chrome.storage.session.remove = async () => { throw Error('storage unavailable'); };
  try {
    assert.equal((await debugSettings({debug:false})).code,'LOG_CLEAR_FAILED');
    assert.equal((await readLog()).enabled,false);
    assert.equal((await debugSettings({debug:true})).code,'LOG_CLEAR_FAILED');
    assert.equal(localStore.get('byok.settings').debug,false);
    chrome.storage.session.remove = remove;
    assert.ok((await debugSettings({debug:true})).ok);
    assert.doesNotMatch(JSON.stringify(await readLog()),/旧的私密内容/);
  } finally {
    chrome.storage.session.remove = remove;
    await debugSettings({debug:false});
  }
});

const words = [
  {source:'pull request',target:'合并请求',targetLang:'zh-CN'},
  {source:'pull request',target:'プルリクエスト',targetLang:'ja'},
  {source:'reader',target:'读取器',targetLang:'zh-CN'},
  {source:'Private project',target:'未命中的译法',targetLang:'zh-CN'}
];
const getBook = () => callPage({type:'byok:get-glossary'});
const saveBook = glossary => callPage({type:'byok:save-glossary',glossary});
async function setBook(entries = words, enabled = true) {
  const saved = await saveBook({ revision:(await getBook()).glossary.revision, entries, enabled });
  assert.equal(saved.ok,true,saved.error);
  return saved.glossary;
}

await test('术语独立保存，拒绝网页读取、覆盖和过期修改，普通设置不携带词表', async () => {
  assert.deepEqual((await getBook()).glossary,{enabled:true,revision:'',entries:[],presets:['ai','dev']});
  const book = await setBook();
  assert.ok(book.revision);
  assert.deepEqual((await getBook()).glossary.entries,words);
  for (const type of ['byok:get-glossary','byok:save-glossary']) {
    assert.equal((await call({type,glossary:book})).code,'FORBIDDEN');
  }
  const writes = await Promise.all([saveBook(book),saveBook(book)]);
  assert.deepEqual(writes.map(r=>r.ok ? 'ok' : r.code).sort(), ['GLOSSARY_CONFLICT','ok']);
  assert.equal((await saveBook({...book,revision:(await getBook()).glossary.revision,entries:[words[0],words[0]]})).code,'GLOSSARY_INVALID');
  const config = await call({type:'byok:page-config'});
  const state = await callPage({type:'byok:get-state'});
  assert.ok(config.hasGlossary);
  assert.equal((await call({type:'byok:page-config',targetLang:'de'})).hasGlossary,false);
  assert.doesNotMatch(JSON.stringify([config,state]),/pull request|合并请求|未命中/);
});

await test('Chrome 仅接收本批命中的术语，修改影响新轮次，停止后旧令牌失效', async () => {
  await callPage({type:'byok:save-settings',patch:{provider:'local',targetLang:'zh-CN'}});
  await setBook();
  const begin = await call({type:'byok:begin-run',targetLang:'zh-CN'});
  assert.equal(begin.hasGlossary,true);
  assert.doesNotMatch(JSON.stringify(begin),/合并请求|未命中/);
  const msg = {type:'byok:prepare-local-terms',runToken:begin.runToken,targetLang:'zh-CN',
    items:[{id:'0',text:'Pull Request'},{id:'1',text:'Review a pull request'}]};
  await setBook([],false);
  // Chrome 在本机翻译，长时间阅读后仍应使用启动时的词表。
  const key = 'byok.run.7';
  sessionStore.set(key,{...sessionStore.get(key),at:Date.now()-31*60*1000});
  const result = await call(msg);
  assert.equal(result.ok,true,result.error);
  assert.equal(result.items[0].direct,'合并请求');
  assert.match(result.items[1].text,/^Review a \{\{TERM_\d+\}\}$/);
  assert.doesNotMatch(JSON.stringify(result),/未命中|プルリクエスト/);
  assert.equal((await call({...msg,runToken:'wrong'})).code,'RUN_EXPIRED');
  const quick = {type:msg.type,quick:true,selectionId:'select-1',targetLang:'zh-CN',items:[{id:'selection',text:'Pull Request'}]};
  assert.equal((await call(quick)).items[0].direct,null);
  await setBook();
  assert.equal((await call(quick)).items[0].direct,'合并请求');
  await call({type:'byok:cancel',runToken:begin.runToken});
  assert.equal((await call(msg)).code,'RUN_EXPIRED');
});

await test('AI 先脱敏再固定术语，精确命中不发请求，日志保留真实报文', async () => {
  await callPage({type:'byok:save-settings',patch:{...settings,debug:true}});
  localStore.set('byok.keys',{[`deepseek@${new URL(settings.baseUrl).origin}`]:'sk-test-key'});
  await setBook();
  const {runToken}=await call({type:'byok:begin-run'});
  const sent=[];
  try {
    await withFetch(async (_url,init)=>{
      sent.push(init.body);
      const input = JSON.parse(JSON.parse(init.body).messages.at(-1).content);
      return chatResponse(Object.fromEntries(Object.entries(input).map(([k,v])=>[k,'译 '+v])));
    }, async ()=>{
      const exact=await translatePage(runToken,'Pull Request');
      assert.equal(exact.items[0].text,'合并请求');
      assert.equal(exact.meta.requests,0);
      assert.equal(sent.length,0);
      const res=await call({type:'byok:translate',runToken,targetLang:'zh-CN',items:[
        {id:'p',text:'Send a pull request to reader@example.org.'},{id:'q',text:'pull request'}
      ]});
      assert.deepEqual(res.items,[{id:'p',text:'译 Send a 合并请求 to reader@example.org.'},{id:'q',text:'合并请求'}]);
      assert.equal(sent.length,1);
      const body=JSON.parse(sent[0]);
      assert.match(body.messages[0].content,/TERM/);
      assert.deepEqual(JSON.parse(body.messages.at(-1).content),{t1:'Send a {{TERM_1}} to {{EMAIL_1}}.'});
      const quick={type:'byok:translate-quick',selectionId:'select-2',defaultProvider:settings.provider,
        engineBaseUrl:settings.baseUrl,provider:settings.provider,targetLang:'ja'};
      const result=await call({...quick,items:[{id:'selection',text:'Pull Request'}]});
      assert.equal(result.items[0].text,'プルリクエスト');
      assert.equal(sent.length,1);
      const logs=(await callPage({type:'byok:get-debug-log'})).entries;
      assert.ok(logs.some(entry=>entry.request?.body===sent[0]));
      assert.doesNotMatch(JSON.stringify([logs,sent]),/合并请求|读取器|reader@example|未命中|プルリクエスト|pull request/i);
      const dict=await call({...quick,items:[{id:'def0',text:'Pull Request'}]});
      assert.equal(dict.items[0].text,'译 Pull Request');
    });
  } finally { await callPage({type:'byok:save-settings',patch:{debug:false}}); }
});

await test('漏段只重试缺少的段落，重试沿用脱敏和术语标记，按原文字数扣减额度',async()=>{
  await setBook();
  const {runToken}=await call({type:'byok:begin-run'});
  const items = [
    {id:'a',text:'Add a pull request.'},
    {id:'b',text:'Email the pull request to reader@example.org.'},
    {id:'c',text:'pull request'}
  ];
  const bodies=[];
  await withFetch(async(_url,init)=>{
    const input = JSON.parse(JSON.parse(init.body).messages.at(-1).content);
    bodies.push(input);
    return chatResponse({t1:input.t1});
  },async()=>{
    const response=await call({type:'byok:translate',runToken,items});
    assert.deepEqual(response.items,[
      {id:'a',text:'Add a 合并请求.'},
      {id:'b',text:'Email the 合并请求 to reader@example.org.'},
      {id:'c',text:'合并请求'}
    ]);
    const second='Email the {{TERM_1}} to {{EMAIL_1}}.';
    assert.deepEqual(bodies,[{t1:'Add a {{TERM_1}}.',t2:second},{t1:second}]);
    assert.equal(sessionStore.get('byok.run.7').spent,items[0].text.length+2*items[1].text.length);
  });
});

await test('外部服务报错时，仍返回同批已在本机匹配的固定译文',async()=>{
  await setBook();
  const {runToken}=await call({type:'byok:begin-run'});
  await withFetch(async()=>({ok:false,status:401,text:async()=>'unauthorized'}),async()=>{
    const response=await call({type:'byok:translate',runToken,items:[
      {id:'a',text:'pull request'},{id:'b',text:'Review a pull request'}
    ]});
    assert.equal(response.code,'HTTP_401');
    assert.equal(response.ok,false);
    assert.deepEqual(response.items,[{id:'a',text:'合并请求'}]);
  });
});

await test('术语标记丢失时保留原文，不展示错误译文，不泄漏术语重发',async()=>{
  await setBook();
  const {runToken} = await call({type:'byok:begin-run'});
  let hits=0;
  await withFetch(async()=>{hits++;return chatResponse({t1:'模型漏掉术语',t2:'正常译文'});}, async()=>{
    const reply=await call({type:'byok:translate',runToken,items:[
      {id:'one',text:'Review a pull request'},{id:'two',text:'Other text'}
    ]});
    assert.deepEqual(reply.items,[{id:'two',text:'正常译文'}]);
    assert.equal(reply.meta.incomplete,true);
    assert.equal(hits,1);
  });
});

await test('传统翻译只发送替换后的文本，精确命中、占位符和停用开关均生效', async()=>{
  await callPage({type:'byok:save-settings',patch:{provider:'bing'}});
  await setBook();
  let {runToken}=await call({type:'byok:begin-run'});
  const requests=[];
  await withFetch(async(_url,init)=>{
    const payload=JSON.parse(init.body);requests.push(...payload);
    return {ok:true,status:200,text:async()=>JSON.stringify(payload.map(text=>({translations:[{text:'译 '+text}]})))};
  }, async()=>{
    assert.equal((await translatePage(runToken,'Pull request')).items[0].text,'合并请求');
    assert.equal((await translatePage(runToken,'New pull request')).items[0].text,'译 New 合并请求');
    assert.deepEqual(requests,['New {{TERM_1}}']);
    assert.equal(sessionStore.get('byok.run.7').spent,'New pull request'.length);
    await setBook(words,false);
    ({runToken}=await call({type:'byok:begin-run'}));
    assert.equal((await translatePage(runToken,'New pull request')).items[0].text,'译 New pull request');
    assert.equal(requests.length,2);
    await callPage({type:'byok:clear-all'});
    assert.deepEqual((await getBook()).glossary.entries,[]);
    assert.equal(sessionStore.has('byok.run.7'),false);
  });
});

await test('预置词按需匹配，网页沿用启动时分组，划词读取最新分组，清空恢复默认',async()=>{
  await callPage({type:'byok:save-settings',patch:{provider:'local',targetLang:'zh-CN'}});
  assert.equal(localStore.has('byok.glossary'),false);
  const begin = await call({type:'byok:begin-run',targetLang:'zh-CN'});
  assert.equal(begin.hasGlossary,true);
  assert.equal((await call({type:'byok:page-config',targetLang:'zh-TW'})).hasGlossary,false);
  const snapshot = sessionStore.get('byok.run.7').glossary;
  assert.deepEqual(snapshot.presets,['ai','dev']);
  assert.deepEqual(snapshot.entries,[]);
  const book = (await getBook()).glossary;
  const save = await saveBook({...book,presets:['finance']});
  assert.equal(save.ok,true,save.error);
  assert.doesNotMatch(JSON.stringify([begin,snapshot,localStore.get('byok.glossary')]),/合并请求|上下文窗口|自由现金流/);
  const msg = {type:'byok:prepare-local-terms',runToken:begin.runToken,targetLang:'zh-CN',
    items:[{id:'selection',text:'pull request'}]};
  const quick = {...msg,quick:true,selectionId:'preset-selection'};
  assert.equal((await call(msg)).items[0].direct,'合并请求');
  assert.equal((await call(quick)).items[0].direct,null);
  assert.equal((await call({...quick,items:[{id:'selection',text:'free cash flow'}]})).items[0].direct,'自由现金流');
  const bad = await saveBook({...save.glossary,presets:['invented']});
  assert.equal(bad.code,'GLOSSARY_INVALID');
  const off=await saveBook({...save.glossary,presets:[]});
  assert.equal(off.ok,true);
  assert.equal((await call({type:'byok:page-config'})).hasGlossary,false);
  await callPage({type:'byok:clear-all'});
  assert.deepEqual((await getBook()).glossary.presets,['ai','dev']);
  assert.equal(localStore.has('byok.glossary'),false);
});

await test('旧词表升级保留自定义优先级与停用状态，旧设置页的保存不能重新启用已关分组', async()=>{
  const legacy = {revision:'legacy-revision',enabled:false,entries:[{...words[0],target:'拉取请求'}]};
  localStore.set('byok.glossary',legacy);
  assert.equal((await call({type:'byok:page-config'})).hasGlossary,false);
  const book = (await getBook()).glossary;
  assert.deepEqual(book.entries,legacy.entries);
  const active = await saveBook({...book,enabled:true});
  assert.equal(active.ok,true);
  const quick = {type:'byok:prepare-local-terms',targetLang:'zh-CN',quick:true,selectionId:'old',
    items:[{id:'selection',text:'Pull Request'}]};
  assert.equal((await call(quick)).items[0].direct,'拉取请求');
  const off = await saveBook({...active.glossary,presets:[]});
  const oldSave = await saveBook({...legacy,enabled:true,revision:off.glossary.revision,entries:[]});
  assert.deepEqual(oldSave.glossary.presets,[]);
  assert.equal((await call(quick)).items[0].direct,null);
  await callPage({type:'byok:clear-all'});
});

await test('开始选区后暂停批内下一次外发，取消选区后继续原轮次', async () => {
  await callPage({type:'byok:save-settings',patch:{provider:'volcengine'}});
  const {runToken}=await call({type:'byok:begin-run'});
  let release, started, ticket;
  const waiting = new Promise(resolve=>{started=resolve});
  const sent = [];
  chrome.tabs.get=async()=>({id:7,url:'https://example.com/article'});
  chrome.scripting.executeScript=async()=>[{documentId:'doc-current',result:true}];
  chrome.tabs.sendMessage=async(id,msg)=>{ if(msg.type==='byok:pick-region') ticket=msg.ticket; return {ok:true,approvedIds:msg.segmentIds}; };
  await withFetch(async(url,init)=>{
    sent.push(JSON.parse(init.body).text);
    if(sent.length===1) await new Promise(resolve=>{release=resolve;started()});
    return new Response(JSON.stringify({translation:'译文'}),{status:200});
  }, async()=>{
    const active=call({type:'byok:translate',runToken,targetLang:'zh-CN',
      items:[{id:'a',text:'First part'},{id:'b',text:'Second part'}]});
    await waiting;
    await callPage({type:'byok:pick-region',tabId:7,expectedUrl:'https://example.com/article'});
    release();
    await new Promise(resolve=>setTimeout(resolve,180));
    const during=sent.slice();
    await call({type:'byok:end-picker',ticket});
    assert.deepEqual(during,['First part']);
    assert.ok((await active).ok);
    assert.deepEqual(sent,['First part','Second part']);
  });
});

await test('旧文档的选区不能挂起同标签页的新文档', async () => {
  const page = 'https://example.com/article';
  chrome.tabs.get = async () => ({id:7, url:page});
  chrome.scripting.executeScript = async () => [{documentId:'previous', result:true}];
  let ticket;
  chrome.tabs.sendMessage = async (_,msg) => {
    if (msg.type === 'byok:pick-region') ticket = msg.ticket;
    return {ok:true,approvedIds:msg.segmentIds};
  };
  assert.ok((await callPage({type:'byok:pick-region',tabId:7,expectedUrl:page})).ok);
  const {runToken} = await call({type:'byok:begin-run'},7,'current');
  let sent = false;
  await withFetch(async () => {
    sent = true;
    return new Response(JSON.stringify({translation:'译文'}),{status:200});
  }, async () => {
    const active = call({type:'byok:translate',runToken,targetLang:'zh-CN',
      items:[{id:'a',text:'New page'}]},7,'current');
    await Promise.race([active,new Promise(resolve => setTimeout(resolve,350))]);
    const started = sent;
    await call({type:'byok:end-picker',ticket},7,'previous');
    assert.ok((await active).ok);
    assert.ok(started);
  });
});

const pageCall = (type, data = {}) => call({type:'byok:'+type,...data},7,'doc-precision');
async function precisionStart(){
  localStore.set('byok.settings',normalizeSettings({provider:'local',masking:true}));
  localStore.set('byok.keys',{'deepseek@https://api.deepseek.com':'sk-precision-fixture'});
  localStore.delete('byok.glossary');
  chrome.permissions.contains=async()=>true;
  chrome.tabs.sendMessage=async(_,msg)=>({ok:true,approvedIds:msg.segmentIds});
  const {runToken}=await pageCall('begin-run',{targetLang:'zh-CN'});
  return {purpose:'paragraph',runToken,provider:'deepseek',targetLang:'zh-CN',
    selectionId:'precision-test',preset:'dev',items:[{id:'selection',text:'Only this paragraph'}]};
}

await test('精译先核对当前文档与可用引擎，预览不外发，确认只用一次',async()=>{
  const input=await precisionStart();
  const received=[];
  await withFetch(async(url,init)=>{
    assert.equal(new URL(url).host,'api.deepseek.com');
    received.push(JSON.parse(JSON.parse(init.body).messages.at(-1).content));
    return chatResponse({t1:'只翻译本段'});
  },async()=>{
    const result=await pageCall('paragraph-engines',input);
    assert.ok(result.ok,result.error);
    const ids=result.engines.map(e=>e.id);
    assert.ok(ids.includes('local')&&ids.includes('deepseek')&&!ids.includes('tencent')&&!ids.includes('openai'));
    assert.equal((await pageCall('translate-quick',input)).ok,false);
    for (const extra of [{targetLang:'ja'},{provider:'openai'},{provider:'tencent'},
      {items:[{id:'selection',text:'x'.repeat(5001)}]},{items:[...input.items,...input.items]}]) {
      assert.equal((await pageCall('preview-paragraph',{...input,...extra})).ok,false);
    }
    const preview=await pageCall('preview-paragraph',input);
    assert.ok(preview.ticket,preview.error);
    assert.equal(preview.context,undefined);
    assert.equal(preview.chars,input.items[0].text.length);
    assert.match(preview.receiver,/api\.deepseek\.com/);
    assert.equal(received.length,0);
    const request={...input,ticket:preview.ticket};
    const translated=await pageCall('translate-quick',request);
    assert.equal(translated.items?.[0].text,'只翻译本段',translated.error);
    assert.equal((await pageCall('translate-quick',request)).ok,false);
    assert.deepEqual(received,[{t1:'Only this paragraph'}]);
    assert.equal(localStore.get('byok.settings').provider,'local');
    const local={...input,provider:'local',preset:undefined,quick:true};
    const ready=await pageCall('preview-paragraph',local);
    assert.equal(ready.chars,0);
    assert.equal((await pageCall('prepare-local-terms',{...local,ticket:ready.ticket})).items[0].text,input.items[0].text);
  });
});

await test('邻段脱敏后再预览，禁止改写、越权、复用和向非 AI 夹带',async()=>{
  const input={...await precisionStart(),context:{before:'Email reader@example.org',after:'Other ⟦1⟧'}};
  const received=[];
  await withFetch(async(url,init)=>{
    received.push(JSON.parse(JSON.parse(init.body).messages.at(-1).content));
    return chatResponse({t1:'精译',context:'不得混入'});
  },async()=>{
    for(const patch of [{provider:'bing'},{context:{before:'A'.repeat(601)}},{preset:'untrusted'}]) {
      assert.equal((await pageCall('preview-paragraph',{...input,...patch})).ok,false);
    }
    for(const patch of [{items:[{id:'selection',text:'Another'}]},{preset:'finance'},{context:{before:'Different'}}]) {
      const {ticket}=await pageCall('preview-paragraph',input);
      assert.equal((await pageCall('translate-quick',{...input,ticket,...patch})).ok,false);
    }
    const preview=await pageCall('preview-paragraph',input);
    assert.ok(preview.ok,preview.error);
    assert.doesNotMatch(JSON.stringify(preview),/reader@/);
    assert.match(preview.context.before,/EMAIL_/);
    assert.equal(preview.chars,preview.text.length+preview.context.before.length+preview.context.after.length);
    assert.equal(received.length,0);
    const translated=await pageCall('translate-quick',{...input,ticket:preview.ticket});
    assert.deepEqual(translated.items,[{id:'selection',text:'精译'}]);
    assert.deepEqual(received,[{t1:preview.text,context:preview.context}]);
    for (const revoke of ['dom','permissions','cancel','settings']) {
      const {ticket}=await pageCall('preview-paragraph',input);
      assert.ok(ticket);
      if (revoke==='dom') chrome.tabs.sendMessage=async()=>({ok:false});
      if (revoke==='permissions') chrome.permissions.contains=async()=>false;
      if (revoke==='cancel') await pageCall('cancel-selection',{selectionId:input.selectionId});
      if (revoke==='settings') localStore.set('byok.settings',settings);
      assert.equal((await pageCall('translate-quick',{...input,ticket})).ok,false,revoke);
      chrome.permissions.contains=async()=>true;
      chrome.tabs.sendMessage=async(_,msg)=>({ok:true,approvedIds:msg.segmentIds});
    }
    assert.equal(received.length,1);
  });
});

await test('本站术语按真实来源串行保存，冲突不覆盖，手动刷新只返回命中变化的索引',async()=>{
  const input=await precisionStart();
  const term={source:'Alpha',target:'本站译法',targetLang:'zh-CN',scope:'site',origin:'https://forged.invalid'};
  const both=await Promise.all([
    pageCall('add-term',term),
    call({type:'byok:add-term',...term},8,'doc-other-tab')
  ]);
  assert.equal(both.filter(x=>x.ok).length,1);
  assert.match(both.find(x=>!x.ok).error,/重复|已存在/);
  assert.equal(both.find(x=>x.ok).glossary,undefined);
  const {entries}=(await getBook()).glossary;
  assert.equal(entries.length,1);
  assert.equal(entries[0].origin,'https://example.com');
  assert.ok((await pageCall('add-term',{...term,scope:'global',target:'全局译法'})).ok);
  const local={runToken:input.runToken,targetLang:'zh-CN',items:[{id:'q',text:'Alpha'}]};
  assert.equal((await pageCall('prepare-local-terms',local)).items[0].direct,null);
  const result=await pageCall('refresh-terms',{...local,texts:['No changes','Use Alpha now','Alpha']});
  assert.deepEqual(result.changed,[1,2]);
  assert.equal((await pageCall('prepare-local-terms',local)).items[0].direct,'本站译法');
  assert.deepEqual((await pageCall('refresh-terms',{...local,texts:['Alpha']})).changed,[]);
  assert.equal((await pageCall('prepare-local-terms',{...local,quick:true,selectionId:'selection',items:[{id:'selection',text:'Alpha'}]})).items[0].direct,'本站译法');
  const site=await pageCall('begin-run',{targetLang:'zh-CN'});
  assert.equal((await pageCall('prepare-local-terms',{...local,runToken:site.runToken})).items[0].direct,'本站译法');
});

await test('精译复查页面时更换同接口密钥，旧请求不得发出',async()=>{
  const input=await precisionStart();
  const {ticket}=await pageCall('preview-paragraph',input);
  let sent=0;
  chrome.tabs.sendMessage=async(_,msg)=>{
    if (msg.type==='byok:verify-paragraph') {
      const updated=await callPage({type:'byok:save-key',provider:'deepseek',baseUrl:settings.baseUrl,key:'sk-replaced'});
      assert.ok(updated.ok);
    }
    return {ok:true};
  };
  await withFetch(async()=>{sent++;return chatResponse({t1:'Late'});},async()=>{
    assert.equal((await pageCall('translate-quick',{...input,ticket})).ok,false);
    assert.equal(sent,0);
  });
});

await test('精译限制替换后的长度，邻段同样保护本站术语',async()=>{
  const input=await precisionStart();
  await pageCall('add-term',{scope:'site',source:'Alpha',target:'本站指定词',targetLang:'zh-CN'});
  const long={...input,items:[{id:'selection',text:'Alpha '.repeat(180)+'x'.repeat(3900)}]};
  assert.equal((await pageCall('preview-paragraph',long)).ok,false);
  const preview=await pageCall('preview-paragraph',{...input,context:{before:'Earlier Alpha term',after:''}});
  assert.ok(preview.ok);
  assert.doesNotMatch(preview.context.before,/Alpha|本站指定词/);
  assert.match(preview.context.before,/TERM_1/);
});


const ref={tabId:7,expectedUrl:'https://example.com/article'};
const restoreDefaults=async()=>{
  const {provider,baseUrl,model}=(await callPage({type:'byok:get-state'})).settings;
  return siteAction('set-site-engine',{mode:'inherit',provider,baseUrl,model});
};
const siteAction=(name,extra={})=>callPage({type:'byok:'+name,...ref,...extra});
chrome.tabs.get=async id=>({id,url:ref.expectedUrl,incognito:id===9});
await test('记忆仅由扩展界面按真实标签来源设置，无痕和错页不能开启',async()=>{
  await precisionStart();
  assert.equal((await siteAction('get-state')).site?.days,0);
  assert.equal((await pageCall('set-memory',{...ref,days:7})).ok,false);
  for(const days of [-1,1.1,31,'7',null]) assert.equal((await siteAction('set-memory',{days})).ok,false);
  assert.equal((await siteAction('set-memory',{days:7,expectedUrl:'https://example.com/moved'})).ok,false);
  assert.equal((await siteAction('set-memory',{days:7,tabId:9})).ok,false);
  assert.ok((await siteAction('set-memory',{days:7,origin:'https://fake.example'})).ok);
  assert.equal((await siteAction('get-state')).site.days,7);
  assert.equal((await siteAction('get-state',{tabId:9})).site.days,0);
  const incognito=await new Promise(resolve=>handlerRef.fn({type:'byok:begin-run'},{
    id:'testextid',url:ref.expectedUrl,tab:{id:9,url:ref.expectedUrl,incognito:true}
  },resolve));
  assert.equal(incognito.reading.days,0);
  assert.equal((await pageCall('clear-memory',ref)).ok,false);
  assert.equal((await siteAction('clear-memory')).ok,true);
  assert.equal((await siteAction('get-state')).site.days,0);
});

await test('限制为本机后旧轮次、划词、查词和精译都不能发出请求',async()=>{
  await precisionStart();
  localStore.set('byok.settings',{...settings,onlineDictionary:true});
  const previous=await pageCall('begin-run');
  assert.equal((await pageCall('set-site-engine',{...ref,mode:'local'})).ok,false);
  assert.ok((await siteAction('set-site-engine',{mode:'local'})).ok);
  const cfg=await pageCall('page-config');
  assert.equal(cfg.settings.provider,'local');
  assert.equal(cfg.settings.onlineDictionary,false);
  assert.equal(cfg.engines.classic.length,0);
  assert.deepEqual(cfg.engines.ai.map(e=>e.id),['local']);
  assert.equal((await callPage({type:'byok:get-state'})).settings.provider,settings.provider);
  const input={purpose:'paragraph',provider:'deepseek',targetLang:'zh-CN',runToken:(await pageCall('begin-run')).runToken,
    items:[{id:'selection',text:'Secret words'}],selectionId:'locked'};
  const events=[];
  await withFetch(async url=>{events.push(url);return chatResponse({t1:'No'});},async()=>{
    assert.equal((await pageCall('translate',{...input,runToken:previous.runToken})).ok,false);
    assert.equal((await pageCall('word-data',{word:'hello',selectionId:'locked'})).ok,false);
    assert.equal((await pageCall('translate-quick',{...input,purpose:'',defaultProvider:'local',engineBaseUrl:''})).ok,false);
    assert.equal((await pageCall('preview-paragraph',input)).ok,false);
    assert.deepEqual((await pageCall('paragraph-engines',input)).engines.map(e=>e.id),['local']);
  });
  assert.equal(events.length,0);
  const stale={mode:'inherit',provider:'local',baseUrl:'',model:'chrome-builtin'};
  assert.equal((await siteAction('set-site-engine',stale)).ok,false);
  assert.equal((await pageCall('page-config')).settings.provider,'local');
  assert.ok((await restoreDefaults()).ok);
});

await test('绑定后切换全局仍用原接收方，端点、密钥和权限失效时停止',async()=>{
  await precisionStart();
  const chosen=(await siteAction('get-state')).site.engines.find(e=>e.id==='deepseek');
  assert.ok(chosen);
  const binding={mode:'bound',provider:chosen.id,baseUrl:chosen.baseUrl,model:chosen.model};
  assert.equal((await siteAction('set-site-engine',{...binding,baseUrl:chosen.baseUrl+'/other'})).ok,false);
  assert.ok((await siteAction('set-site-engine',binding)).ok);
  assert.equal((await pageCall('page-config')).settings.provider,'deepseek');
  localStore.set('byok.settings',normalizeSettings({provider:'bing'}));
  assert.equal((await pageCall('begin-run')).settings.provider,'deepseek');
  localStore.set('byok.settings',{...settings,baseUrl:binding.baseUrl+'/changed'});
  assert.equal((await pageCall('begin-run')).ok,false);
  localStore.set('byok.settings',settings);
  assert.equal((await pageCall('begin-run',{provider:'local'})).ok,false);
  chrome.permissions.contains=async()=>false;
  assert.equal((await pageCall('begin-run')).ok,false);
  chrome.permissions.contains=async()=>true;
  localStore.delete('byok.keys');
  assert.equal((await pageCall('begin-run')).ok,false);
  assert.ok((await siteAction('get-state')).site.error);
  assert.ok((await restoreDefaults()).ok);
});

await test('本页用量包含同一段的重试，精译预览不入账，确认后单独计数',async()=>{
  await precisionStart();
  localStore.set('byok.settings',settings);
  const input={purpose:'paragraph',provider:settings.provider,targetLang:'zh-CN',runToken:(await pageCall('begin-run')).runToken,
    items:[{id:'selection',text:'Translate this'}],selectionId:'usage'};
  const usage=async()=> (await pageCall('run-usage',input)).usage;
  let called=0;
  await withFetch(async()=>chatResponse(++called===1?{t1:'首段'}:{t1:'另段'}),async()=>{
    const result=await pageCall('translate',{...input,items:[{id:'a',text:'First'},{id:'b',text:'Second'}]});
    assert.ok(result.ok);
    const {ticket}=await pageCall('preview-paragraph',input);
    const snapshot=await usage();
    assert.equal(snapshot.remoteRequests,2);
    assert.equal(snapshot.tokenUsage,null);
    assert.equal(snapshot.remoteChars,17);
    assert.equal(snapshot.remainingChars,settings.pageCharBudget-17);
    assert.equal(snapshot.precisionChars,0);
    assert.ok((await pageCall('translate-quick',{...input,ticket})).ok);
    assert.equal((await usage()).precisionChars,14);
    assert.equal((await usage()).remoteRequests,2);
    assert.equal(called,3);
  });
});

await test('只有本轮网页每个请求都返回当前模型的有效 token 用量才能估价',async()=>{
  await precisionStart();
  localStore.set('byok.settings',settings);
  const {runToken}=await pageCall('begin-run');
  const snapshot=async()=> (await pageCall('run-usage',{runToken})).usage;
  let n=0;
  await withFetch(async()=>({ok:true,status:200,text:async()=>JSON.stringify({
    choices:[{message:{content:'{"t1":"已完成"}'}}],
    model:++n<3 ? settings.model : 'another-model',
    usage:{prompt_tokens:35,completion_tokens:20,total_tokens:55}
  })}),async()=>{
    for (const s of ['One','Two']) assert.ok((await pageCall('translate',{runToken,items:[{id:'a',text:s}]})).ok);
    assert.deepEqual((await snapshot()).tokenUsage,{input:70,output:40});
    assert.ok((await pageCall('translate',{runToken,items:[{id:'a',text:'Three'}]})).ok);
    assert.equal((await snapshot()).tokenUsage,null);
  });
});

await test('清除失败返回错误并已停用记忆，重试成功且旧页面不得用新授权写入',async()=>{
  await precisionStart();
  await siteAction('set-memory',{days:7});
  const run=await pageCall('begin-run');
  const remove=indexedDB.deleteDatabase;
  indexedDB.deleteDatabase=()=>{throw new Error('模拟存储失败');};
  try {
    const failure=await callPage({type:'byok:clear-memory'});
    assert.equal(failure.code,'MEMORY_CLEAR_FAILED');
    assert.equal((await siteAction('get-state')).site.days,0);
  } finally { indexedDB.deleteDatabase=remove; }
  assert.ok((await callPage({type:'byok:clear-memory'})).ok);
  await siteAction('set-memory',{days:30});
  const result=await pageCall('memory-write',{runToken:run.runToken,termsRevision:run.termsRevision,
    sourceLang:'en',targetLang:'zh-CN',texts:['old value'],translations:['旧译文']});
  assert.equal(result.written,0);
  assert.ok((await siteAction('clear-memory')).ok);
});

for (const change of ['permission','key','none']) {
  await test('请求重试前复核权限和密钥，累计用量包含服务重试 '+change,async()=>{
    await precisionStart();
    localStore.set('byok.settings',settings);
    localStore.delete('byok.stats');
    const {runToken}=await pageCall('begin-run');
    let tries=0;
    await withFetch(async()=>{
      if (++tries===1) {
        if (change==='permission') chrome.permissions.contains=async()=>false;
        if (change==='key') localStore.set('byok.keys',{'deepseek@https://api.deepseek.com':'sk-updated'});
        return {ok:false,status:503,text:async()=>'{}'};
      }
      return chatResponse({t1:'第二次'});
    },async()=>{
      const res=await pageCall('translate',{runToken,items:[{id:'a',text:'Retry'}]});
      assert.equal(tries,change==='none'?2:1);
      assert.equal(res.ok,change==='none');
      const {usage}=await pageCall('run-usage',{runToken});
      assert.equal(usage.remoteRequests,tries);
      if (res.ok) {
        assert.equal(res.meta.requests,2);
        assert.equal(localStore.get('byok.stats').chars,10);
      }
    });
    chrome.permissions.contains=async()=>true;
  });
}
await test('连续被截断的译文不会标记为完整',async()=>{
  await precisionStart();
  localStore.set('byok.settings',settings);
  const {runToken}=await pageCall('begin-run');
  await withFetch(async()=>chatResponse({t1:'只收到开头'},'length'),async()=>{
    const res=await pageCall('translate',{runToken,items:[{id:'a',text:'Truncated answer'}]});
    assert.ok(!res.ok || res.meta.incomplete);
  });
});

await test('开启本站记忆比全局清除早到，延迟取得标签页不能把记忆重新打开',async()=>{
  const get=chrome.tabs.get;
  let resume;
  const gate=new Promise(resolve=>{resume=resolve;});
  chrome.tabs.get=async id=>{await gate;return get(id);};
  try {
    const enable=siteAction('set-memory',{days:7});
    const erase=callPage({type:'byok:clear-memory'});
    await new Promise(resolve=>setTimeout(resolve,25));
    resume();
    assert.ok((await enable).ok);
    assert.ok((await erase).ok);
    assert.equal((await siteAction('get-state')).site.days,0);
  } finally {chrome.tabs.get=get;}
});
await test('先绑定云端后选仅本机，慢到的标签页查询不能覆盖后一次选择',async()=>{
  await precisionStart();
  const engine=(await siteAction('get-state')).site.engines.find(e=>e.id==='deepseek');
  const get=chrome.tabs.get;
  let resume;
  const gate=new Promise(resolve=>{resume=resolve;});
  let calls=0;
  chrome.tabs.get=async id=>{if (++calls===1) await gate;return get(id);};
  try {
    const bind=siteAction('set-site-engine',{mode:'bound',provider:engine.id,model:engine.model,baseUrl:engine.baseUrl});
    const local=siteAction('set-site-engine',{mode:'local'});
    await new Promise(resolve=>setTimeout(resolve,30));
    resume();
    assert.ok((await bind).ok);
    assert.ok((await local).ok);
    assert.equal((await siteAction('get-state')).site.policy.mode,'local');
  } finally {chrome.tabs.get=get;await restoreDefaults();}
});

await test('网页未确认段落编号时不发送，核对期间其他网页仍可开始翻译',async()=>{
  await precisionStart();
  localStore.set('byok.settings',settings);
  const {runToken}=await pageCall('begin-run');
  let release, waiting;
  const paused=new Promise(resolve=>{waiting=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  chrome.tabs.sendMessage=async(_,msg)=>{
    if (msg.type==='byok:verify-document') {
      waiting();
      await gate;
    }
    return {ok:true};
  };
  let sent=0;
  await withFetch(async()=>{sent++;return chatResponse({t1:'迟到'});},async()=>{
    const active=pageCall('translate',{runToken,items:[{id:'a',text:'Stale paragraph'}]});
    await paused;
    const other=call({type:'byok:begin-run'},22);
    const first=await Promise.race([other,new Promise(resolve=>setTimeout(resolve,350))]);
    release();
    assert.equal((await active).code,'RUN_EXPIRED');
    assert.equal(sent,0);
    assert.ok((await other).ok);
    assert.ok(first?.ok,'一个页面暂停响应不应挂起其他标签页');
  });
});

await test('等待网页确认段落时更换密钥，旧凭据不得发送或扣费',async()=>{
  await precisionStart();
  localStore.set('byok.settings',settings);
  const {runToken}=await pageCall('begin-run');
  let sent=0;
  chrome.tabs.sendMessage=async(_,msg)=>{
    if (msg.type==='byok:verify-document') {
      await callPage({type:'byok:save-key',provider:'deepseek',baseUrl:settings.baseUrl,key:'sk-updated'});
    }
    return {ok:true,approvedIds:msg.segmentIds};
  };
  await withFetch(async()=>{sent++;return chatResponse({t1:'迟到'});},async()=>{
    const result=await pageCall('translate',{runToken,items:[{id:'a',text:'Old key'}]});
    assert.equal(sent,0);
    assert.equal(result.code,'PRIVACY_CHANGED');
    assert.equal((await pageCall('run-usage',{runToken})).usage.remoteRequests,0);
  });
});

await test('导航后旧文档失效，不能继续发第二次请求',async()=>{
  await precisionStart();
  localStore.set('byok.settings',settings);
  const {runToken}=await pageCall('begin-run');
  let calls=0;
  chrome.tabs.sendMessage=async(id,msg,options)=>{
    if (options?.documentId==='doc-precision' && calls) throw Error('旧文档已卸载');
    return {ok:true,approvedIds:msg.segmentIds};
  };
  await withFetch(async()=>{
    calls++;
    return {ok:false,status:400,text:async()=>'{}'};
  },async()=>{
    await pageCall('translate',{runToken,items:[{id:'a',text:'Old tab'}]});
    assert.equal(calls,1);
  });
});
console.log(`background-test: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
