/* 调试日志：字段白名单、完整请求/响应、字节预算、展示与限流，以及接线。
 * 纯逻辑直接导入；接线部分读源码做静态断言，防止文档或界面先于实现漂移。 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DEBUG_BYTE_BUDGET,
  DEBUG_LOG_KEY,
  DEBUG_MAX_AGE_MS,
  PAGE_DEBUG_EVENTS,
  SELECTION_DEBUG_EVENTS,
  appendDebugEntry,
  buildDebugExportFilename,
  createRateLimiter,
  debugLogBytes,
  formatDebugEntry,
  formatDebugExport,
  formatDebugLog,
  normalizeDebugLog,
  sanitizeDebugEntry
} from '../lib/debug.js';

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error('    ' + ((error && error.message) || error).split('\n')[0]);
  }
}

console.log('debug');

test('常量：7 天保留窗口、1MB 字节预算、session 键名固定', () => {
  assert.equal(DEBUG_MAX_AGE_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(DEBUG_BYTE_BUDGET, 1024 * 1024);
  assert.equal(DEBUG_LOG_KEY, 'byok.debugLog');
  assert.ok(PAGE_DEBUG_EVENTS.includes('start'));
  assert.ok(PAGE_DEBUG_EVENTS.includes('restore'));
  assert.ok(SELECTION_DEBUG_EVENTS.includes('open'));
  assert.ok(SELECTION_DEBUG_EVENTS.includes('exchange'));
});

test('顶层非白名单字段仍然丢弃，结构化字段保留', () => {
  const entry = sanitizeDebugEntry({
    module: 'run',
    event: 'start',
    level: 'warn',
    ms: 123.4,
    batches: 3,
    provider: 'deepseek',
    model: 'deepseek-chat',
    host: 'https://api.deepseek.com/v1/chat?key=sk-secret#x',
    code: 'http_429',
    text: '顶层正文不应出现',
    translation: '顶层译文不应出现',
    apiKey: 'sk-live-secret',
    cookie: 'session=abc',
    url: 'https://example.com/path?token=1',
    body: { content: 'x' }
  });
  assert.deepEqual(Object.keys(entry).sort(), [
    'at', 'batches', 'code', 'event', 'host', 'level', 'model', 'module', 'ms', 'provider'
  ]);
  assert.equal(entry.host, 'api.deepseek.com', 'host 只保留 hostname');
  assert.equal(entry.code, 'HTTP_429');
  assert.equal(entry.ms, 123);
  assert.equal(JSON.stringify(entry).includes('sk-secret'), false);
});

test('完整请求参数和完整响应体可以原样读回', () => {
  const body = {
    model: 'deepseek-chat',
    temperature: 0.2,
    max_tokens: 512,
    messages: [{ role: 'user', content: '页面原文 Hello world' }]
  };
  const responseBody = JSON.stringify({ choices: [{ message: { content: '完整响应译文' } }] });
  const entry = sanitizeDebugEntry({
    module: 'provider',
    event: 'exchange',
    request: {
      method: 'post',
      url: 'https://api.deepseek.com/v1/chat/completions?trace=1',
      body
    },
    response: { status: 200, body: responseBody }
  });
  assert.equal(entry.request.method, 'POST');
  assert.equal(entry.request.url, 'https://api.deepseek.com/v1/chat/completions?trace=1');
  assert.deepEqual(entry.request.body, body, '请求体不能丢 model/temperature/max_tokens/messages');
  assert.equal(entry.response.status, 200);
  assert.equal(entry.response.body, responseBody, '响应体不能截断或改写');
});

test('划词元字段：mode、chars、engine 保留且受限', () => {
  const entry = sanitizeDebugEntry({
    module: 'selection',
    event: 'open',
    mode: 'word',
    chars: 42,
    engine: 'local',
    provider: 'local'
  });
  assert.equal(entry.mode, 'word');
  assert.equal(entry.chars, 42);
  assert.equal(entry.engine, 'local');
  const clamped = sanitizeDebugEntry({ module: 'selection', event: 'open', chars: -1, mode: 'word<script>' });
  assert.equal(clamped.chars, 0);
  assert.equal(clamped.mode, 'wordscript');
});

test('表单请求体也能完整保留', () => {
  const params = new URLSearchParams();
  params.set('sourceText', '表单原文');
  params.set('target', 'zh');
  const entry = sanitizeDebugEntry({
    module: 'provider',
    event: 'exchange',
    request: { method: 'POST', url: 'https://example.test/translate', body: params },
    response: { status: 200, body: 'ok' }
  });
  assert.equal(entry.request.body, 'sourceText=%E8%A1%A8%E5%8D%95%E5%8E%9F%E6%96%87&target=zh');
});

test('Authorization / Cookie 只留头名和存在，不写值', () => {
  const entry = sanitizeDebugEntry({
    module: 'provider',
    event: 'exchange',
    request: {
      method: 'POST',
      url: 'https://api.deepseek.com/v1/chat/completions',
      headers: {
        Authorization: 'Bearer sk-live-secret',
        Cookie: 'session=abc123',
        'Content-Type': 'application/json'
      },
      body: '{}'
    },
    response: { status: 200, body: '{}' }
  });
  assert.deepEqual(entry.request.headers, {
    authorization: true,
    cookie: true,
    'content-type': 'application/json'
  });
  const dump = JSON.stringify(entry);
  assert.equal(dump.includes('Bearer'), false);
  assert.equal(dump.includes('sk-live-secret'), false);
  assert.equal(dump.includes('abc123'), false);
});

test('调试日志和导出都隐藏查询参数中的凭据、鉴权值与接口回显', () => {
  const entry = {
    module:'provider', event:'exchange',
    request:{method:'POST',url:'https://api.test/v1?token=ExampleQuery#secret',
      headers:{Authorization:'Bearer ExampleOpaqueKey'},body:{messages:[{content:'Bearer ExampleValue'}]}},
    response:{status:401,body:JSON.stringify({error:'Invalid credential ExampleOpaqueKey',api_key:'OpaqueOtherValue'})}
  };
  const clean=sanitizeDebugEntry(entry);
  assert.equal(clean.request.url,'https://api.test/v1?token=***');
  assert.doesNotMatch(JSON.stringify(clean),/ExampleQuery|ExampleOpaqueKey|ExampleValue|OpaqueOtherValue/);
  assert.doesNotMatch(formatDebugExport([entry]),/ExampleQuery|ExampleOpaqueKey|ExampleValue|OpaqueOtherValue/);
});

test('缺少 module 或 event 的条目直接丢弃', () => {
  assert.equal(sanitizeDebugEntry({ event: 'start' }), null);
  assert.equal(sanitizeDebugEntry({ module: 'run' }), null);
  assert.equal(sanitizeDebugEntry(null), null);
  assert.equal(sanitizeDebugEntry('run/start'), null);
});

test('非法级别回落到 info，超界数值被夹紧', () => {
  const entry = sanitizeDebugEntry({ module: 'run', event: 'x', level: 'verbose', ms: -5, batches: 99999 });
  assert.equal(entry.level, 'info');
  assert.equal(entry.ms, 0);
  assert.equal(entry.batches, 1000);
  const empty = sanitizeDebugEntry({ module: 'run', event: 'x', ms: 'abc' });
  assert.equal('ms' in empty, false);
});

test('控制字符和超长元字段被清掉', () => {
  const entry = sanitizeDebugEntry({
    module: 'run\n\u0000start',
    event: 'e'.repeat(80),
    model: 'gpt 4 omini ' + 'x'.repeat(100),
    code: 'bad code!'
  });
  assert.equal(entry.module, 'runstart');
  assert.equal(entry.event.length, 32);
  assert.equal(entry.model.length <= 64, true);
  assert.equal(/[\s\u0000]/.test(entry.model), false);
  assert.equal(entry.code, 'BADCODE');
});

test('不设条数上限：305 条小记录全部保留', () => {
  let list = [];
  for (let i = 0; i < 305; i += 1) {
    list = appendDebugEntry(list, { module: 'batch', event: 'response', batches: i }, { now: 1000 + i });
  }
  assert.equal(list.length, 305);
  assert.equal(list[0].batches, 0);
  assert.equal(list[304].batches, 304);
  assert.equal(list[0].at, 1000);
});

test('超过 7 天的记录在追加时被淘汰', () => {
  const now = 100 * 24 * 60 * 60 * 1000;
  let list = appendDebugEntry([], { module: 'batch', event: 'old' }, { now: now - 8 * 24 * 60 * 60 * 1000 });
  list = appendDebugEntry(list, { module: 'batch', event: 'recent' }, { now: now - 6 * 24 * 60 * 60 * 1000 });
  assert.equal(list.length, 2);
  list = appendDebugEntry(list, { module: 'batch', event: 'new' }, { now });
  assert.equal(list.length, 2, '超过 7 天的 old 应被淘汰');
  assert.deepEqual(list.map((entry) => entry.event), ['recent', 'new']);
});

test('按总字节预算从最旧记录开始淘汰', () => {
  let list = [];
  for (let i = 0; i < 5; i += 1) {
    list = appendDebugEntry(
      list,
      { module: 'provider', event: 'exchange', request: { method: 'POST', url: 'https://x.test', body: 'a'.repeat(900) } },
      { budget: 2500, now: i }
    );
  }
  assert.ok(list.length >= 1 && list.length < 5);
  assert.equal(list.at(-1).at, 4, '最新一条必须保留');
  assert.ok(debugLogBytes(list) <= 2500);
});

test('默认 1MB 预算会淘汰最旧记录，保留最新记录', () => {
  const now = 100 * 24 * 60 * 60 * 1000;
  let list = [];
  for (let i = 0; i < 2; i += 1) {
    list = appendDebugEntry(
      list,
      { module: 'provider', event: 'exchange', request: { method: 'POST', url: 'https://x.test', body: 'a'.repeat(600000) } },
      { now }
    );
  }
  assert.equal(list.length, 1, '两条各约 600KB，超过 1MB 后应淘汰最旧一条');
  assert.equal(list[0].request.body.length, 600000);
  assert.ok(debugLogBytes(list) <= DEBUG_BYTE_BUDGET);
});

test('最新响应超过预算时完整保留，后续结束事件不会挤掉正文', () => {
  const huge = '译'.repeat(100000) + '响应末尾';
  const opts = {budget: 1000, now: 2};
  let list = appendDebugEntry([{at:1,module:'run',event:'begin'}], {
    module:'provider',event:'exchange',request:{url:'https://api.test',body:'原文'},
    response:{status:200,body:huge}
  }, opts);
  list = appendDebugEntry(list, {module:'run',event:'done'}, opts);
  const read = normalizeDebugLog(list, opts.budget, opts.now);
  assert.equal(read[0].request.body, '原文');
  assert.equal(read[0].response.body, huge);
  assert.ok(formatDebugExport(read).includes(huge));
  const next = appendDebugEntry(list, {module:'provider', event:'exchange', response:{body:'下次'}},opts);
  assert.equal(next.at(-1).response.body, '下次');
  assert.ok(debugLogBytes(next) <= opts.budget);
});

test('最新请求接近预算时，结束摘要不能顶掉请求', () => {
  const exchange = sanitizeDebugEntry({module:'provider',event:'exchange',response:{body:'x'.repeat(950)}}, 1);
  const list = appendDebugEntry([exchange], {module:'run',event:'done'}, {budget:debugLogBytes([exchange])+1,now:2});
  assert.deepEqual(list,[exchange]);
});

test('GET 查询串与响应保留原始编码、重复参数和普通头值，隐去凭据', () => {
  const query = 'sourceText=Hello%20World%26%2B&to=zh&to=en';
  const raw = {module:'provider', event:'exchange',
    request:{method:'GET',url:'https://user:pass@api.test/t?' + query + '&%61pi_key=ExampleSecret#fragment',
      headers:new Headers({'Accept':'text/plain','X-API-Key':'ExampleHidden'})},
    response:{status:400,headers:new Headers({'X-Trace':'trace567','Set-Cookie':'SESSION=private'}),
      body:'error line 1\nline 2: trailing text\n'}
  };
  const [entry] = normalizeDebugLog(appendDebugEntry([],raw));
  assert.equal(entry.request.url, 'https://api.test/t?' + query + '&%61pi_key=***');
  assert.equal(entry.request.headers.accept, 'text/plain');
  assert.equal(entry.response.headers['x-trace'], 'trace567');
  for (const view of [formatDebugLog([entry]),formatDebugExport([entry])]) {
    assert.ok(view.includes(query));
    assert.ok(view.includes('text/plain') && view.includes('trace567'));
    assert.ok(view.includes(raw.response.body));
    assert.doesNotMatch(view,/ExampleSecret|ExampleHidden|user:pass|SESSION=private|fragment/);
  }
});

test('GET 里的译文参数也过滤正文凭据，普通文本和统计字段不变', () => {
  const body = '{"usage":{"prompt_tokens":9,"completion_tokens":20},"message":"preserve mytoken=example"}';
  const entry = sanitizeDebugEntry({module:'provider',event:'exchange',
    request:{url:'https://api.test/?sourceText=keep+password%3DDoNotRecord+tail'},response:{body}});
  assert.equal(new URL(entry.request.url).searchParams.get('sourceText'),'keep password=*** tail');
  assert.equal(entry.response.body,body);
});

test('读回时再过滤一遍手改存储塞进的字段，并过滤超过 7 天的记录', () => {
  const now = 100 * 24 * 60 * 60 * 1000;
  const list = normalizeDebugLog([
    { at: now - 8 * 24 * 60 * 60 * 1000, level: 'info', module: 'run', event: 'old', text: 'leak' },
    { at: now - 6 * 24 * 60 * 60 * 1000, level: 'info', module: 'run', event: 'begin', text: 'leak' },
    { module: '', event: 'x' },
    { at: now, level: 'error', module: 'provider', event: 'http', code: 'HTTP_500' }
  ], DEBUG_BYTE_BUDGET, now);
  assert.equal(list.length, 2);
  assert.equal('text' in list[0], false);
  assert.equal(list[0].event, 'begin');
  assert.equal(list[1].code, 'HTTP_500');
});

test('展示与复制格式包含完整请求/响应', () => {
  const entry = {
    at: new Date(2026, 11, 13, 9, 5, 7).getTime(),
    level: 'info',
    module: 'provider',
    event: 'exchange',
    provider: 'deepseek',
    model: 'deepseek-chat',
    host: 'api.deepseek.com',
    ms: 321,
    code: 'OK',
    request: {
      method: 'POST',
      url: 'https://api.deepseek.com/v1/chat/completions?trace=1',
      headers: { authorization: true, 'content-type': true },
      body: { model: 'deepseek-chat', messages: [{ content: '原文' }] }
    },
    response: { status: 200, body: '{"choices":[{"message":{"content":"译文"}}]}' }
  };
  const line = formatDebugEntry(entry);
  assert.match(line, /^\[09:05:07\]/);
  assert.match(line, /provider\/exchange/);
  assert.match(line, /request: POST https:\/\/api\.deepseek\.com\/v1\/chat\/completions\?trace=1\n/);
  assert.match(line, /request headers: .*authorization.*content-type/);
  assert.match(line, /request body: .*deepseek-chat/);
  assert.match(line, /response status: 200/);
  assert.match(line, /response body: .*译文/);
  assert.equal(formatDebugLog([null, undefined]).length, 0);
});

test('导出内容包含文件头、完整时间与完整请求/响应', () => {
  const at = new Date(2026, 11, 13, 9, 5, 7).getTime();
  const exportedAt = new Date(2026, 11, 13, 21, 8, 9).getTime();
  const entry = {
    at,
    level: 'info',
    module: 'provider',
    event: 'exchange',
    ms: 321,
    code: 'OK',
    request: {
      method: 'POST',
      url: 'https://api.deepseek.com/v1/chat/completions?trace=1',
      headers: { authorization: true, 'content-type': true },
      body: { model: 'deepseek-chat', messages: [{ content: '原文' }] }
    },
    response: { status: 200, body: '{"choices":[{"message":{"content":"译文"}}]}' }
  };
  const text = formatDebugExport([entry], { exportedAt });
  assert.match(text, /^BYOK翻译 调试日志\n导出时间：2026-12-13 21:08:09\n条数：1\n保留策略：最近 7 天 .*1 ?MB.*\n/);
  assert.match(text, /\[2026-12-13 09:05:07\]/);
  assert.match(text, /provider\/exchange/);
  assert.match(text, /ms=321/);
  assert.match(text, /code=OK/);
  assert.match(text, /request: POST https:\/\/api\.deepseek\.com\/v1\/chat\/completions\?trace=1\n/);
  assert.match(text, /request body: .*deepseek-chat/);
  assert.match(text, /response status: 200/);
  assert.match(text, /response body: .*译文/);
});

test('导出文件名使用本地时间 YYYYMMDD-HHmmss', () => {
  assert.equal(
    buildDebugExportFilename(new Date(2026, 0, 2, 3, 4, 5)),
    'byok-debug-20260102-030405.log'
  );
});

test('页面侧限流：窗口内最多 12 条，窗口过后恢复', () => {
  const allow = createRateLimiter({ limit: 12, windowMs: 60000 });
  for (let i = 0; i < 12; i += 1) assert.equal(allow(7, 1000 + i), true);
  assert.equal(allow(7, 1100), false);
  assert.equal(allow(8, 1100), true, '不同标签页分开计数');
  assert.equal(allow(7, 62000), true);
});

test('后台接线：开关、run 生命周期、分批、TTL、取消与完整请求/响应', () => {
  const bg = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  assert.match(bg, /storage\.session/);
  assert.equal(bg.includes('DEBUG_MAX_ENTRIES'), false, '不再保留 300 条上限');
  assert.match(bg, /DEBUG_BYTE_BUDGET/);
  assert.equal(bg.includes('byok:debug-test'), false, '测试日志消息必须移除');
  // 开关、清空和在途报文的执行顺序在 background-flow-test 中用消息实测。
  assert.match(bg, /byok:debug-session/);
  assert.match(bg, /module: 'run',\s*event: 'begin'/);
  assert.match(bg, /module: 'run',\s*event: 'start'/);
  assert.match(bg, /module: 'run',\s*event: 'done'/);
  assert.match(bg, /module: 'run',\s*event: 'cancel'/);
  assert.match(bg, /module: 'batch',\s*event: 'retry'/);
  assert.match(bg, /module: 'ttl',\s*event: 'expired'/);
  assert.match(bg, /event: 'exchange'/);
  assert.match(bg, /createLogger: \(\) => captureExchange\(settings\)/);
  assert.match(bg, /byok:get-debug-log/);
  assert.match(bg, /byok:clear-debug-log/);
  assert.match(bg, /PAGE_DEBUG_EVENTS/);
  assert.match(bg, /allowPageDebug/);
});

test('设置页：自动翻译站点有添加入口、模态框、权限申请与移除错误态', () => {
  const html = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
  assert.match(html, /id="addSiteBtn"/);
  assert.match(html, /id="siteDialog"/);
  assert.match(html, /<dialog[^>]+id="siteDialog"/);
  assert.match(html, /id="siteInput"/);
  assert.match(html, /id="siteSubmit"/);
  assert.match(html, /id="siteError"/);
  const js = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  assert.match(js, /normalizeSiteHost/);
  assert.match(js, /chrome\.permissions\.request/);
  assert.match(js, /showModal\(\)/);
  assert.match(js, /type: 'byok:set-rule'/);
  assert.match(js, /浏览器没有授予该站点权限/);
  assert.match(js, /移除站点失败/);
});

test('开发者模式：警告、开关、日志视口、说明分层，说明在日志面板外', () => {
  const html = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
  assert.match(html, /class="debug-warning"/);
  assert.match(html, /class="debug-toggle"/);
  assert.match(html, /class="debug-console"/);
  assert.match(html, /class="debug-help"/);
  assert.match(html, /id="debugState"/);
  assert.match(html, /id="debugConsoleTitle"/);
  assert.match(html, /id="debugLog"/);
  assert.match(html, /id="debugExport"/);
  assert.match(html, />导出</);
  assert.match(html, /最近 7 天 · .*1 ?MB/);
  assert.equal(html.includes('300 条'), false, 'UI 不再出现 300 条上限');
  assert.match(html, /控制台位置/);
  assert.match(html, /Service Worker/);

  const help = html.indexOf('class="debug-help"');
  const consoleEnd = html.indexOf('</div>\n\n      <div class="debug-help"');
  assert.ok(help > 0 && consoleEnd > 0 && help > consoleEnd, '说明应放在日志面板之后，而不是面板里面');
  const js = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  assert.match(js, /function updateDebugControls/);
  assert.match(js, /ui\.debugRefresh\.disabled/);
  assert.match(js, /ui\.debugExport\.disabled = !enabled \|\| !hasEntries/);
  assert.match(js, /ui\.debugCopy\.disabled/);
  assert.match(js, /ui\.debugClear\.disabled/);
  assert.match(js, /buildDebugExportFilename/);
  assert.match(js, /formatDebugExport/);
  assert.match(js, /new Blob/);
  assert.match(js, /URL\.createObjectURL/);
  assert.equal(js.includes('byok:debug-test'), false, '设置页不再发送测试日志消息');
  assert.equal(js.includes('chrome.downloads'), false, '导出不依赖 downloads 权限');
  assert.equal(js.includes('fetch('), false, '导出不发起网络请求');
});

test('设置页：TOC、开关、红色原文提示、刷新/复制/清空与空态', () => {
  const html = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
  assert.match(html, /href="#developer">开发者模式/);
  assert.match(html, /id="developer"/);
  assert.match(html, /id="debugMode"/);
  assert.match(html, /id="debugRefresh"/);
  assert.match(html, /id="debugCopy"/);
  assert.match(html, /id="debugClear"/);
  assert.match(html, /id="debugLog"/);
  assert.match(html, /class="debug-warning"/);
  assert.match(html, /可能包含页面原文、译文/);
  assert.match(html, /关闭开发者模式会立即清空/);
  const js = readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  assert.match(js, /byok:get-debug-log/);
  assert.match(js, /byok:clear-debug-log/);
  assert.match(js, /formatDebugLog/);
  assert.match(js, /debug-empty/);
  assert.match(js, /debug-payload/);
});

test('调试默认关闭，普通页面事件只上报事件名', () => {
  const settings = readFileSync(new URL('../lib/settings.js', import.meta.url), 'utf8');
  assert.match(settings, /debug: false/);
  assert.match(settings, /debug: src\.debug === true/);
  const content = readFileSync(new URL('../content.js', import.meta.url), 'utf8');
  const reports = [...content.matchAll(/byok:debug',\s*event:\s*'([a-z]+)'/g)].map((m) => m[1]);
  assert.deepEqual(reports.sort(), ['restore', 'start']);
  assert.equal(/byok:debug'[^}]*text/.test(content), false);
});

console.log(`debug-test: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
