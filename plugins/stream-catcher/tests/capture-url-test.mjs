/* 手动地址抓取分支的离线自测：node tests/capture-url-test.mjs */
import fs from 'node:fs';
import vm from 'node:vm';

const ROOT = new URL('../', import.meta.url);
const src = fs.readFileSync(new URL('background.js', ROOT), 'utf8');
const namingSrc = fs.readFileSync(new URL('naming.js', ROOT), 'utf8');

const log = { merge: [], download: [], msgListeners: [], created: [], removed: [], updated: [] };
const PAGE = 'https://media.example/watch/episode-8.html';
const STREAM = 'https://cdn.example/media/episode-8/index.m3u8';

const pages = new Map([
  ['https://media.example/dynamic/1.html', `<html><head><title>动态加载示例</title></head><body><div id="player"></div></body></html>`],
  ["https://media.example/dynamic/2.html", `<html><head><title>动态加载示例2</title></head><body></body></html>`],
  [PAGE, `<html><head><title>示例剧集 第08集完整版免费在线观看-示例影视</title></head>
    <script>window.player={"url":"${STREAM.replaceAll('/', '\\/')}"};</script></html>`],
  ['https://example.com/', '<html><head><title>No media</title></head></html>']
]);

const bodies = new Map(); // 无后缀地址：url -> { body, type }

const fetchStub = async (url) => {
  const key = String(url);
  const entry = bodies.get(key);
  if (entry) {
    return new Response(entry.body, { status: 200, headers: { 'content-type': entry.type } });
  }
  const body = pages.get(key);
  return new Response(body || '', { status: body ? 200 : 404 });
};

const chrome = {
  webRequest: {
    onBeforeRequest: { addListener(fn) { log.sniffListener = fn; } },
    onHeadersReceived: { addListener(fn) { log.headerListener = fn; } }
  },
  tabs: {
    onRemoved: { addListener() {} },
    query: async () => [{ id: 1, title: '示例剧集 第08集' }],
    get: async () => ({ id: 1, title: '示例剧集 第08集' }),
    create: async (opts) => {
      log.created.push(opts);
      if (log.onCreate) log.onCreate(opts);
      return { id: 42, ...opts };
    },
    update: async (id, props) => { log.updated.push({ id, props }); return { id, ...props }; },
    remove: async (id) => { log.removed.push(id); }
  },
  runtime: {
    getURL: (file) => 'chrome-extension://test/' + file,
    onMessage: { addListener(fn) { log.msgListeners.push(fn); } },
    getContexts: async () => [{}],
    sendMessage: async (message) => {
      if (message.type === 'mergeBatch') {
        for (const t of message.tasks || []) log.merge.push(t.url);
        log.mergeTitle = message.title;
      }
      return { ok: true };
    }
  },
  offscreen: { createDocument: async () => {} },
  downloads: {
    download: async (options) => { log.download.push(options); return 1; },
    onChanged: { addListener() {} },
    onDeterminingFilename: { addListener(fn) { log.nameListener = fn; } }
  },
  storage: {
    session: { get: async () => ({}), set: async () => {} },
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
  AbortSignal,
  setTimeout,
  clearTimeout,
  crypto: globalThis.crypto,
  fetch: fetchStub,
  Promise
};
vm.createContext(ctx);
// buildState 会读授权状态；这个文件不加载 licensing.js，给个桩
ctx.getLicenseStatus = async () => ({ state: 'trial', remaining: 7 });
ctx.requireLicense = ctx.getLicenseStatus;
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

/* 2) 再贴一次同一个 m3u8：已在队列里，应该被去重拦下 */
log.merge.length = 0;
let dupMsg = '';
try { await ctx.captureFromUrl(STREAM); } catch (e) { dupMsg = e.message; }
check('重复地址不再入队', log.merge.length === 0 && /已经在队列里/.test(dupMsg), dupMsg);

/* 2.1) 换个地址正常入队 */
const r2 = await ctx.captureFromUrl('https://cdn.example.com/v2/index.m3u8');
check('贴 m3u8 直接进入合并', r2.kind === 'merge' && log.merge.length === 1 && log.merge[0] === 'https://cdn.example.com/v2/index.m3u8', r2.kind);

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
ctx.SNIFF_TIMEOUT_MS = 300;
let emptyError = '';
try { await ctx.captureFromUrl('https://example.com/'); } catch (error) { emptyError = error.message; }
check('无流地址给出可操作提示', /没找到|页面打开失败/.test(emptyError), emptyError.slice(0, 60));

/* 7.1) HTML 里没有地址时：后台标签页嗅探 */
{
  log.created.length = 0;
  log.removed.length = 0;
  log.updated.length = 0;
  log.merge.length = 0;
  const SNIFFED = 'https://cdn.dynamic.example/v/1/index.m3u8?auth_key=abc';
  let fires = 0;
  log.onCreate = () => {
    if (fires++) return;
    setTimeout(() => {
      log.sniffListener({ tabId: 42, type: 'xmlhttprequest', url: 'https://cdn.dynamic.example/v/1/seg0.ts' });
      log.sniffListener({ tabId: 42, type: 'media', url: SNIFFED });
    }, 60);
  };
  const r = await ctx.captureFromUrl('https://media.example/dynamic/1.html');
  log.onCreate = null;
  check('无地址时后台开标签页且不改焦点', log.created.length === 1 && log.created[0].active === false, JSON.stringify(log.created));
  check('临时标签页建好后被静音', log.updated.some((u) => u.id === 42 && u.props.muted === true), JSON.stringify(log.updated));
  check('从页面网络请求里捞到 m3u8 并开始合并', r.kind === 'merge' && r.via === 'sniff' && log.merge[0] === SNIFFED, JSON.stringify({ kind: r.kind, via: r.via, merged: log.merge[0] }));
  check('嗅探结束关闭临时标签页', log.removed.includes(42), log.removed.join(','));
}

/* 7.1.1) 页面只有 DASH：靠响应头抓到无后缀 mpd，单文件直接下载 */
{
  const MPD_URL = 'https://cdn.dash.example/play/stream';
  const xml = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period><AdaptationSet mimeType="video/mp4">
<Representation id="v" bandwidth="1200000"><BaseURL>movie.mp4</BaseURL></Representation>
</AdaptationSet></Period></MPD>`;
  bodies.set(MPD_URL, { body: xml, type: 'application/dash+xml' });
  pages.set('https://media.example/dynamic/3.html', '<html><head><title>DASH 站点</title></head><body></body></html>');
  log.created.length = 0;
  log.download.length = 0;
  log.merge.length = 0;
  log.onCreate = () => {
    setTimeout(() => {
      log.headerListener({
        tabId: 42,
        type: 'xmlhttprequest',
        url: MPD_URL,
        responseHeaders: [{ name: 'Content-Type', value: 'application/dash+xml' }]
      });
    }, 60);
  };
  const r = await ctx.captureFromUrl('https://media.example/dynamic/3.html');
  log.onCreate = null;
  check('嗅探到无后缀 mpd：单文件直链走下载', r.kind === 'download' && log.download[0]?.url === 'https://cdn.dash.example/play/movie.mp4', JSON.stringify({ r, d: log.download }));
}

/* 7.2) 嗅探超时给出可操作提示 */
{
  log.created.length = 0;
  let err = '';
  try { await ctx.captureFromUrl('https://media.example/dynamic/2.html'); } catch (e) { err = e.message; }
  check('嗅探超时提示先播放再合并', /没找到.*m3u8/.test(err) && /点击播放/.test(err), err.slice(0, 80));
}

/* 7.3) 删除单条 / 清空已结束 */
{
  const a = await ctx.startBatch('https://a.com/rm-1.m3u8', '');
  const b = await ctx.startBatch('https://a.com/rm-2.m3u8', '');
  const list0 = (await ctx.buildState(1)).tasks;
  check('删除前两个任务都在', list0.some((t) => t.id === a.ids[0]) && list0.some((t) => t.id === b.ids[0]));

  const removed = await ctx.removeTask(a.ids[0]);
  const list1 = (await ctx.buildState(1)).tasks;
  check('删除单条只去掉那一条', removed.ok && !list1.some((t) => t.id === a.ids[0]) && list1.some((t) => t.id === b.ids[0]), JSON.stringify(removed));

  // 把 b 标成失败，c 保持排队，然后清空
  ctx.fromOffscreen({ type: 'task', task: { id: b.ids[0], status: 'failed', text: '失败', error: 'HTTP 404' } });
  const list2 = (await ctx.buildState(1)).tasks;
  const cleared = await ctx.clearFinishedTasks();
  const list3 = (await ctx.buildState(1)).tasks;
  check('清空只删已结束的任务', cleared.removed >= 1 && !list3.some((t) => t.status === 'failed') && list3.some((t) => t.status === 'pending'), `${cleared.removed} | 剩 ${list3.map((t) => t.status).join(',')}`);
  check('清空前确实有失败项', list2.some((t) => t.id === b.ids[0] && t.status === 'failed'));
}

/* 8) 批量解析与去重 */
{
  const url = 'https://a.com/one.m3u8?token=a,b;c';
  const r = ctx.parseBatch(url + ',https://b.example/2.m3u8 https://b.example/3.m3u8');
  check('批量：保留签名里的逗号和分号', r.urls.length === 3 && r.urls[0] === url, JSON.stringify(r));
  const batch = await ctx.captureFromUrl(url + '\nhttps://b.example/2.m3u8\nhttps://b.example/2.m3u8');
  check('粘贴多行 m3u8 时保留签名并去重', batch.kind === 'batch' && batch.queued === 2 && batch.dup === 1 && log.merge.includes(url));
  for (const id of batch.ids) await ctx.removeTask(id);
  const candidates = ctx.extractCandidates('http://site.test', '<video src="//cdn.test/file.m3u8?x=1&amp;y=2">');
  check('解析协议相对地址和 HTML 转义查询参数', candidates[0].url === 'http://cdn.test/file.m3u8?x=1&y=2');
  check('脚本文件或查询参数中的伪后缀不触发合并',
    !ctx.extractCandidates(PAGE, '"https://a.com/test.m3u8.js" "https://a.com/watch?x=a.m3u8"').length);
}
{
  const r = ctx.parseBatch('https://a.com/1.m3u8\n  https://a.com/1.m3u8  \nhttps://a.com/2.m3u8', []);
  check('批量：同一次提交内去重', r.urls.length === 2 && r.dup.length === 1, JSON.stringify(r));
  check('批量：保留首次出现的顺序', r.urls[0] === 'https://a.com/1.m3u8' && r.urls[1] === 'https://a.com/2.m3u8', r.urls.join(','));
  check('批量：报告重复条数', r.dup.length === 1);
}

{
  const r = ctx.parseBatch('https://a.com/1.m3u8', ['https://a.com/1.m3u8']);
  check('批量：已在队列里的地址被跳过', r.urls.length === 0 && r.dup.length === 1, JSON.stringify(r));
}

{
  const r = ctx.parseBatch('https://a.com/1.m3u8#t=3\nhttps://a.com/1.m3u8', []);
  check('批量：仅 hash 不同视为同一地址', r.urls.length === 1 && r.dup.length === 1, JSON.stringify(r));
}

{
  const r = ctx.parseBatch('blob:https://x/1\nfile:///tmp/a.m3u8', []);
  check('批量：不支持的协议计入无法识别', r.urls.length === 0 && r.bad.length === 2, JSON.stringify(r));
}

{
  const first = await ctx.startBatch('https://a.com/dup.m3u8', '');
  check('入队：单地址入队成功', first && first.queued === 1, JSON.stringify(first));
  let dupErr = '';
  try { await ctx.startBatch('https://a.com/dup.m3u8', ''); } catch (e) { dupErr = e.message; }
  check('入队：重复地址被拒并说明原因', /已经在队列里/.test(dupErr), dupErr);
  const second = await ctx.startBatch('https://a.com/other.m3u8', '');
  check('入队：新地址照常入队', second && second.queued === 1, JSON.stringify(second));
  const state = await ctx.buildState(1);
  const pending = state.tasks.filter((t) => t.status === 'pending' || t.status === 'running');
  const ids = pending.map((t) => t.id);
  check('入队：每个任务有独立 id', pending.length === 5 && new Set(ids).size === 5, ids.join(','));
  check('入队：任务保留各自的原始地址', pending.some((t) => t.url === 'https://a.com/other.m3u8') && pending.some((t) => t.url === 'https://a.com/dup.m3u8'), pending.map((t) => t.url).join(' | '));
}

/* 下载文件名兜底：自己产出的 blob 地址要建议回 .ts 名字，别的下载不动它 */
{
  check('文件名兜底：注册了 onDeterminingFilename 监听', typeof log.nameListener === 'function');
  let suggested = null;
  await ctx.saveBlobUrl('blob:https://example/uuid-1', '示例片 1080p.ts');
  log.nameListener({ url: 'blob:https://example/uuid-1' }, (s) => { suggested = s; });
  check('文件名兜底：对自己的 blob 建议原文件名', suggested && suggested.filename === '示例片 1080p.ts' && suggested.conflictAction === 'uniquify', JSON.stringify(suggested));

  let other = null;
  log.nameListener({ url: 'https://cdn.example/a.mp4' }, (s) => { other = s; });
  check('文件名兜底：其他下载不干预', other === undefined, JSON.stringify(other));
}

/* 多格式直链：不合并，原样交给浏览器下载器 */
{
  const cases = [
    ['https://cdn.example/movie.mov', 'mov'],
    ['https://cdn.example/movie.mkv?sig=1', 'mkv'],
    ['https://cdn.example/part.m4s', 'm4s'],
    ['https://cdn.example/track.m4a', 'm4a'],
    ['https://cdn.example/old.wmv', 'wmv']
  ];
  for (const [url, ext] of cases) {
    log.download.length = 0;
    let r = null;
    try { r = await ctx.captureFromUrl(url); } catch (e) { r = { error: e.message }; }
    const okDownload = r && r.kind === 'download' && log.download.length === 1 && String(log.download[0].filename).endsWith('.' + ext);
    check(`直链：${ext} 走下载并保留扩展名`, okDownload, JSON.stringify({ r, d: log.download }));
  }
  log.download.length = 0;
  let jpg = null;
  try { jpg = await ctx.captureFromUrl('https://cdn.example/cover.jpg'); } catch (e) { jpg = { error: e.message }; }
  check('直链：非媒体后缀不当直链下载', !jpg || jpg.kind !== 'download', JSON.stringify(jpg));
}

/* 播放页里只有一个直链时，同样走下载而不是合并 */
{
  pages.set('https://media.example/single-mp4.html', '<html><head><title>单文件示例</title></head><body><a href="https://cdn.example/single.mp4">play</a></body></html>');
  log.download.length = 0;
  const r = await ctx.captureFromUrl('https://media.example/single-mp4.html');
  check('页面内单个 mp4 直链：走下载分支', r.kind === 'download' && log.download.length === 1, JSON.stringify(r));
}

/* 6) 无后缀地址：按响应头 Content-Type 分流，站点不会因为你没写后缀就抓不到 */
{
  const playlist = '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10,\nseg1.ts\n#EXT-X-ENDLIST';
  bodies.set('https://cdn.example/hls/ep3', { body: playlist, type: 'application/vnd.apple.mpegurl; charset=utf-8' });

  log.merge.length = 0;
  const r = await ctx.captureFromUrl('https://cdn.example/hls/ep3');
  check('无后缀 HLS：识别为播放列表并入队合并', r.kind === 'merge' && log.merge.length === 1 && log.merge[0] === 'https://cdn.example/hls/ep3', JSON.stringify({ kind: r.kind, merged: log.merge }));

  bodies.set('https://cdn.example/dl/abc', { body: 'not-really-mp4', type: 'video/mp4' });
  log.download.length = 0;
  const mp4 = await ctx.captureFromUrl('https://cdn.example/dl/abc');
  check('无后缀 mp4：按响应头补 .mp4 直接下载', mp4.kind === 'download' && String(log.download[0]?.filename).endsWith('.mp4'), JSON.stringify(mp4));

  bodies.set('https://cdn.example/dl/reel', { body: 'webm-bytes', type: 'video/webm' });
  log.download.length = 0;
  const webm = await ctx.captureFromUrl('https://cdn.example/dl/reel');
  check('无后缀 webm：扩展名按响应头补成 .webm', webm.kind === 'download' && String(log.download[0]?.filename).endsWith('.webm'), JSON.stringify(webm));

  bodies.set('https://cdn.example/hls/none', { body: 'HTTP 200 but html', type: 'text/html' });
  let htmlErr = '';
  try { await ctx.captureFromUrl('https://cdn.example/hls/none'); } catch (e) { htmlErr = e.message; }
  check('无后缀但不是媒体：不乱识别成直链', !/已交给浏览器/.test(htmlErr), htmlErr.slice(0, 60));
}

/* 7) DASH：单文件 mpd 直接保存，分片式给出录制提示 */
{
  const single = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT30S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v1" bandwidth="900000" width="1280" height="720">
        <BaseURL>https://cdn.example/files/movie.mp4</BaseURL>
      </Representation>
      <Representation id="v0" bandwidth="300000">
        <BaseURL>https://cdn.example/files/movie-low.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  bodies.set('https://cdn.example/dash/one.mpd', { body: single, type: 'application/dash+xml' });
  log.download.length = 0;
  const r = await ctx.captureFromUrl('https://cdn.example/dash/one.mpd');
  check('单文件 mpd：挑带宽最高的 BaseURL 直接下载', r.kind === 'download' && log.download[0]?.url === 'https://cdn.example/files/movie.mp4', JSON.stringify({ r, d: log.download }));

  const segmented = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate initialization="init.mp4" media="chunk-$Number$.m4s" startNumber="1" duration="4" timescale="1" />
      <Representation id="v1" bandwidth="900000" />
    </AdaptationSet>
  </Period>
</MPD>`;
  bodies.set('https://cdn.example/dash/seg.mpd', { body: segmented, type: 'application/dash+xml' });
  let dashErr = '';
  try { await ctx.captureFromUrl('https://cdn.example/dash/seg.mpd'); } catch (e) { dashErr = e.message; }
  check('分片式 mpd：提示改用录制', /分片式 DASH/.test(dashErr) && /录制/.test(dashErr), dashErr.slice(0, 60));
}

/* 8) 网络嗅探：无后缀播放列表靠响应头进检测列表，分片被折叠 */
{
  log.headerListener({
    tabId: 7,
    type: 'xmlhttprequest',
    url: 'https://cdn.example/stream/index',
    responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }]
  });
  log.sniffListener({ tabId: 7, type: 'xmlhttprequest', url: 'https://cdn.example/stream/seg-1.ts' });
  log.headerListener({
    tabId: 7,
    type: 'xmlhttprequest',
    url: 'https://cdn.example/stream/frag-1.m4s',
    responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }]
  });
  const st = await ctx.buildState(7);
  check('响应头识别无后缀 m3u8 并排在第一', st.streams[0]?.url === 'https://cdn.example/stream/index' && st.streams[0]?.type === 'm3u8', JSON.stringify(st.streams.slice(0, 3)));
  check('有播放列表时分片不再展示', !st.streams.some((s) => s.type === 'ts' || s.type === 'm4s' || s.type === 'aac'), JSON.stringify(st.streams));
  check('video/mp4 分片不会被当成直链候选', !st.streams.some((s) => s.url.endsWith('frag-1.m4s')), JSON.stringify(st.streams));
}

/* 9) 文件名：无后缀直链按响应头补扩展名 */
{
  const name = ctx.buildDownloadName({ url: 'https://cdn.example/dl/abc', remoteName: 'abc', ext: 'webm' });
  check('naming：ext hint 生效', String(name).endsWith('.webm'), String(name));
  const named = ctx.buildDownloadName({ url: 'https://cdn.example/dl/x.mp4', remoteName: 'x.mp4', ext: 'webm' });
  check('naming：远端已有扩展名时不被覆盖', String(named).endsWith('.mp4'), String(named));
}

console.log(results.join('\n'));
const failed = results.some((result) => result.startsWith('FAIL'));
console.log(`\n${failed ? 'SOME FAILED' : 'ALL PASS'}`);
if (failed) process.exitCode = 1;
