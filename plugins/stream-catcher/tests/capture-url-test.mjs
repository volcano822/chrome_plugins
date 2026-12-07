/* 手动地址抓取分支的离线自测：node tests/capture-url-test.mjs */
import fs from 'node:fs';
import vm from 'node:vm';

const ROOT = new URL('../', import.meta.url);
const src = fs.readFileSync(new URL('background.js', ROOT), 'utf8');
const namingSrc = fs.readFileSync(new URL('naming.js', ROOT), 'utf8');

const log = { merge: [], download: [], msgListeners: [] };
const PAGE = 'https://media.example/watch/episode-8.html';
const STREAM = 'https://cdn.example/media/episode-8/index.m3u8';

const pages = new Map([
  [PAGE, `<html><head><title>示例剧集 第08集完整版免费在线观看-示例影视</title></head>
    <script>window.player={"url":"${STREAM.replaceAll('/', '\\/')}"};</script></html>`],
  ['https://example.com/', '<html><head><title>No media</title></head></html>']
]);

const fetchStub = async (url) => {
  const body = pages.get(String(url));
  return {
    ok: Boolean(body),
    status: body ? 200 : 404,
    text: async () => body || ''
  };
};

const chrome = {
  storage: { session: { get: async () => ({}), set: async () => {} } },
  webRequest: { onBeforeRequest: { addListener() {} } },
  tabs: {
    onRemoved: { addListener() {} },
    query: async () => [{ id: 1, title: '示例剧集 第08集' }],
    get: async () => ({ id: 1, title: '示例剧集 第08集' })
  },
  runtime: {
    onMessage: { addListener(fn) { log.msgListeners.push(fn); } },
    getContexts: async () => [{}],
    sendMessage: async (message) => {
      if (message.type === 'merge') {
        log.merge.push(message.url);
        log.mergeTitle = message.title;
      }
      return { ok: true };
    }
  },
  offscreen: { createDocument: async () => {} },
  downloads: {
    download: async (options) => { log.download.push(options); return 1; },
    onChanged: { addListener() {} }
  },
  storage: {
    local: {
      get: async () => ({}),
      set: async () => {}
    }
  }
};

const ctx = {
  chrome,
  navigator: {},
  importScripts() {},
  console,
  URL,
  Blob,
  TextDecoder,
  TextEncoder,
  setTimeout,
  clearTimeout,
  crypto: globalThis.crypto,
  fetch: fetchStub,
  Promise
};
vm.createContext(ctx);
vm.runInContext(namingSrc + '\n' + src, ctx);

const results = [];
const check = (name, ok, extra = '') => {
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  -> ${extra}` : ''}`);
};

/* 1) 播放页：从 HTML/JSON 配置解析流地址 */
const r1 = await ctx.captureFromUrl(PAGE);
check('播放页标题被清洗后传给合并', log.mergeTitle === '示例剧集 第08集', String(log.mergeTitle));
check(
  '播放页解析出唯一 m3u8 并自动开始合并',
  r1.kind === 'merge' && log.merge.length === 1 && log.merge[0] === STREAM,
  JSON.stringify({ kind: r1.kind, merged: log.merge[0] })
);

/* 模拟 offscreen 汇报合并结束，释放任务锁 */
log.msgListeners[0](
  { type: 'mergeFinished', url: 'blob:test/1', size: 1, filename: 'x.ts' },
  { url: 'chrome-extension://test/offscreen.html' },
  () => {}
);
await new Promise((resolve) => setTimeout(resolve, 20));

/* 2) 直接贴 m3u8 */
log.merge.length = 0;
const r2 = await ctx.captureFromUrl(STREAM);
check('贴 m3u8 直接进入合并', r2.kind === 'merge' && log.merge.length === 1, r2.kind);

/* 3) mp4 直链交给下载器 */
const r3 = await ctx.captureFromUrl('https://cdn.example.com/a/b/影片 01.mp4?sig=1');
const d3 = log.download.at(-1);
check(
  'mp4 直链走浏览器下载',
  r3.kind === 'download' && d3.url.startsWith('https://cdn.example.com/a/b/') && /^影片 01 \d{8}-\d{4}\.mp4$/.test(d3.filename),
  JSON.stringify(d3)
);

/* 4) 无协议头自动补 https */
const r4 = await ctx.captureFromUrl('  cdn.example.com/x/y.ts  ');
check(
  '无协议头自动补全',
  r4.kind === 'download' && log.download.at(-1).url === 'https://cdn.example.com/x/y.ts',
  log.download.at(-1).url
);

/* 5) 页面内转义写法 \/ 与 \u002F */
const page = '<script>var p={"url":"https:\\/\\/cdn.a.com\\/v\\/index.m3u8","backup":"https:\\u002F\\u002Fcdn.b.com\\u002Fv2\\u002Findex.m3u8"}</script>';
const candidates = ctx.extractCandidates('https://site.test/p/1.html', page);
check(
  '识别 JSON 转义后的地址',
  candidates.length === 2 && candidates.every((c) => c.type === 'm3u8') && candidates[0].url === 'https://cdn.a.com/v/index.m3u8',
  candidates.map((c) => c.url).join(' , ')
);

/* 6) 非法协议拒绝 */
let protocolError = '';
try { await ctx.captureFromUrl('blob:https://x/abc'); } catch (error) { protocolError = error.message; }
check('拒绝 blob/javascript 协议', /不支持/.test(protocolError), protocolError);

/* 7) 页面里没有流地址时的报错 */
let emptyError = '';
try { await ctx.captureFromUrl('https://example.com/'); } catch (error) { emptyError = error.message; }
check('无流地址给出可操作提示', /没找到|页面打开失败/.test(emptyError), emptyError.slice(0, 60));

console.log(results.join('\n'));
const failed = results.some((result) => result.startsWith('FAIL'));
console.log(`\n${failed ? 'SOME FAILED' : 'ALL PASS'}`);
if (failed) process.exitCode = 1;
