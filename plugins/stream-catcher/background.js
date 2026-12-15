/* 视频流抓取器 · 后台 Service Worker
 * 职责：申请 tabCapture 流 ID、管理 offscreen 文档、嗅探媒体地址、把录好的 Blob 落到本地文件。
 */

importScripts('naming.js', 'licensing-core.js', 'licensing.js');

const OFFSCREEN_URL = 'offscreen.html';

const state = {
  recording: false,
  tabId: null,
  startedAt: 0,
  bytes: 0,
  error: '',
  lastSaved: '',
  tasks: [],
  downloads: {}
};

/** tabId -> Map<url, {url, type, ts}> */
const sniffed = new Map();

const hydrated = (async () => {
  try {
    const { appState } = await chrome.storage.session.get('appState');
    if (!appState) return;
    Object.assign(state, appState);
    for (const id of Object.keys(state.downloads)) checkDownload(Number(id), true);
    if (!state.recording && !state.tasks.some(isActive)) return;
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (!contexts.length) handleOffscreenLoss();
  } catch (_) {}
})();

function persist() {
  try {
    chrome.storage.session.set({ appState: { ...state } }).catch(() => {});
  } catch (_) {}
}

let lastPersist = 0;
function persistSoft() {
  const now = Date.now();
  if (now - lastPersist < 500) return;
  lastPersist = now;
  persist();
}

/* ---------------- 媒体地址嗅探 ---------------- */

/* 可识别并保存的媒体格式：音视频直链一律交给浏览器下载器原样保存，
   m3u8 走合流，mpd 只识别；单文件 DASH 由解析分支单独处理。 */
const VIDEO_EXTS = ['m3u8', 'mpd', 'ts', 'm2ts', 'mts', 'm4s', 'mp4', 'm4v', 'mov', 'mkv', 'webm', 'flv', 'f4v', 'avi', '3gp', 'ogv', 'mpg', 'mpeg', 'wmv'];
const AUDIO_EXTS = ['aac', 'm4a', 'mp3', 'flac', 'ogg', 'wav'];
const MEDIA_EXTS = [...VIDEO_EXTS, ...AUDIO_EXTS];
const MEDIA_RE = new RegExp('\\.(' + MEDIA_EXTS.join('|') + ')$', 'i');

/* 很多站点用无后缀地址（/play?id=8、/hls/index、/stream/abc），后缀判断会漏。
   响应头里的 Content-Type 比地址更像真相：播放列表类型直接采信；
   音视频类型只用于给「贴地址」的无后缀直链补扩展名，不参与嗅探，
   避免把 fMP4 分片当成整片放进检测列表。 */
const MIME_TYPE = new Map([
  ['application/vnd.apple.mpegurl', 'm3u8'],
  ['application/x-mpegurl', 'm3u8'],
  ['audio/mpegurl', 'm3u8'],
  ['audio/x-mpegurl', 'm3u8'],
  ['application/dash+xml', 'mpd'],
  ['video/mp4', 'mp4'],
  ['video/x-m4v', 'm4v'],
  ['video/quicktime', 'mov'],
  ['video/webm', 'webm'],
  ['video/x-matroska', 'mkv'],
  ['video/x-flv', 'flv'],
  ['video/mp2t', 'ts'],
  ['video/3gpp', '3gp'],
  ['video/ogg', 'ogv'],
  ['video/mpeg', 'mpg'],
  ['video/x-msvideo', 'avi'],
  ['video/x-ms-wmv', 'wmv'],
  ['audio/mp4', 'm4a'],
  ['audio/aac', 'aac'],
  ['audio/mpeg', 'mp3'],
  ['audio/flac', 'flac'],
  ['audio/ogg', 'ogg'],
  ['audio/wav', 'wav'],
  ['audio/x-wav', 'wav']
]);
const PLAYLIST_TYPES = new Set(['m3u8', 'mpd']);

function typeFromMime(headers, playlistsOnly) {
  if (!Array.isArray(headers)) return null;
  const header = headers.find((h) => String((h && h.name) || '').toLowerCase() === 'content-type');
  if (!header) return null;
  const mime = String(header.value || '').split(';')[0].trim().toLowerCase();
  const type = MIME_TYPE.get(mime) || null;
  if (!type || (playlistsOnly && !PLAYLIST_TYPES.has(type))) return null;
  return type;
}

function typeFromPath(url) {
  const m = MEDIA_RE.exec(String(url || '').split(/[?#]/, 1)[0]);
  return m ? m[1].toLowerCase() : null;
}

function remember(tabId, url, type) {
  if (!type) return;
  let bucket = sniffed.get(tabId);
  if (!bucket) sniffed.set(tabId, (bucket = new Map()));
  const prev = bucket.get(url);
  if (prev) {
    if (!prev.type) prev.type = type;
    return;
  }
  bucket.set(url, { url, type, ts: Date.now() });
  if (bucket.size > 200) {
    // 先淘汰分片，避免长视频的入口地址被后续分片挤掉。
    for (const item of bucket.values()) {
      if (/^(ts|m4s|aac)$/.test(item.type)) {
        bucket.delete(item.url);
        return;
      }
    }
    bucket.delete(bucket.keys().next().value);
  }
}

function sniff(tabId, url) {
  remember(tabId, url, typeFromPath(url));
}

chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.tabId < 0) return;
    if (d.type === 'main_frame') {
      sniffed.delete(d.tabId);
      return;
    }
    sniff(d.tabId, d.url);
  },
  { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'object', 'other', 'main_frame'] }
);

/* 无后缀的播放列表只能靠响应头认出来。只收 m3u8/mpd，分片不进列表。 */
if (chrome.webRequest.onHeadersReceived) {
  chrome.webRequest.onHeadersReceived.addListener(
    (d) => {
      if (d.tabId < 0) return;
      if (typeFromPath(d.url)) return; // 有后缀的已由 onBeforeRequest 记录
      remember(d.tabId, d.url, typeFromMime(d.responseHeaders, true));
    },
    { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'object', 'other'] },
    ['responseHeaders']
  );
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  sniffed.delete(tabId);
  await hydrated;
  if (state.recording && state.tabId === tabId) {
    try { await stopRecording(); } catch (_) {}
  }
});


/* 有些站点的播放地址由播放器 JS 解密后再请求，HTML 里搜不到。
   兜底：后台开一个静音标签页，让页面自己去请求，再从 webRequest 里捞 .m3u8 */
var SNIFF_TIMEOUT_MS = 15000;
const SNIFF_POLL_MS = 250;

async function sniffPageStream(url, timeoutMs = SNIFF_TIMEOUT_MS) {
  let tabId = null;
  try {
    // createProperties 不接受 muted，只能建完再静音（否则嗅探时会突然出声）
    const tab = await chrome.tabs.create({ url, active: false });
    tabId = tab && tab.id;
    if (tabId != null) {
      sniffed.delete(tabId);
      try { await chrome.tabs.update(tabId, { muted: true }); } catch (_) {}
    }
  } catch (_) {
    return null;
  }
  if (tabId == null) return null;
  const started = Date.now();
  try {
    while (Date.now() - started < timeoutMs) {
      const bucket = sniffed.get(tabId);
      if (bucket) {
        const items = [...bucket.values()];
        const playlist = items.find((i) => i.type === 'm3u8');
        if (playlist) return playlist;
        // 只有 DASH 的站点：返回 mpd，交给单文件分支或给出录制提示
        const dash = items.find((i) => i.type === 'mpd');
        if (dash) return dash;
      }
      await new Promise((r) => setTimeout(r, SNIFF_POLL_MS));
    }
    return null;
  } finally {
    sniffed.delete(tabId);
    try { await chrome.tabs.remove(tabId); } catch (_) {}
  }
}

/* ---------------- offscreen 文档 ---------------- */

// SW 休眠时离屏文档仍可继续工作。仅在文档丢失时终止失去执行者的任务。
function handleOffscreenLoss() {
  const lost = '离屏文档已关闭，请重新尝试';
  let changed = false;
  if (state.recording) {
    state.recording = false;
    state.error = lost;
    changed = true;
  }
  const saving = new Set(Object.values(state.downloads).map((d) => d.taskId));
  for (const t of state.tasks) {
    if (isActive(t) && !saving.has(t.id)) {
      markFailed(t, lost);
      changed = true;
    }
  }
  if (changed) persist();
}

let creatingOffscreen;
function ensureOffscreen() {
  if (!creatingOffscreen) {
    creatingOffscreen = openOffscreen().finally(() => { creatingOffscreen = null; });
  }
  return creatingOffscreen;
}

async function openOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts && contexts.length) return;
  handleOffscreenLoss();
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA', 'BLOBS'],
    justification: '在离屏文档中录制标签页视频流，并把多分片流合并成可下载文件'
  });
}

/* ---------------- 录制 ---------------- */

async function startRecording({ tabId, mimeType, bitrate }) {
  await hydrated;
  if (state.recording) throw new Error('已在录制中，先停止当前录制');

  const tab = await chrome.tabs.get(tabId);
  await ensureOffscreen();

  // 关键：MV3 下在 SW 里取 streamId，交给 offscreen 文档消费
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });

  const res = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'start',
    streamId,
    mimeType,
    bitrate,
    title: tab.title || 'page'
  });
  if (!res || !res.ok) throw new Error((res && res.error) || '录制启动失败');

  state.recording = true;
  state.tabId = tabId;
  state.startedAt = Date.now();
  state.bytes = 0;
  state.error = '';
  persist();
}

async function stopRecording() {
  await hydrated;
  if (!state.recording) return;
  try {
    const res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' });
    if (!res?.ok) throw new Error(res?.error || '未收到录制响应');
  } catch (e) {
    state.recording = false;
    state.error = '停止失败：' + String((e && e.message) || e);
    persist();
    throw e;
  }
}

/* 合并并发（1–8），存在 storage.local，默认 4 */
const CONC_DEFAULT = 4;

async function readMergeSettings() {
  try {
    const { concurrency, skipOtherResolutions } = await chrome.storage.local.get(['concurrency', 'skipOtherResolutions']);
    const v = Math.floor(Number(concurrency));
    return {
      concurrency: v >= 1 && v <= 8 ? v : CONC_DEFAULT,
      skipOtherResolutions: skipOtherResolutions === true
    };
  } catch (_) {
    return { concurrency: CONC_DEFAULT, skipOtherResolutions: false };
  }
}

/* 批量地址：每行一个，也接受空格/逗号分隔；同一次提交内去重，并且跳过已在队列里的地址 */
function canonicalUrl(u) {
  try {
    const x = new URL(u);
    x.hash = '';
    return x.href;
  } catch (_) {
    return String(u);
  }
}

// 保留地址内的空格、逗号和分号，只有后面跟着新地址时才当成分隔符。
function splitInput(raw) {
  return String(raw || '').trim().split(/(?:[\r\n]+|[ \t,，、;；]+(?=(?:[a-z][\w+.-]*:|\/\/|(?:[\w-]+\.)+[\w-]+\/)))/i).filter(Boolean);
}

function parseBatch(raw, existing = [], allowNoSuffix = false) {
  const seen = new Set(existing);
  const urls = [];
  const dup = [];
  const bad = [];
  for (const piece of Array.isArray(raw) ? raw : splitInput(raw)) {
    const s = piece.trim();
    if (!s) continue;
    let u;
    try {
      u = normalizeUrl(s);
      const path = new URL(u).pathname;
      if (!/\.m3u8$/i.test(path) && !allowNoSuffix) throw new Error('批量仅支持 m3u8');
    } catch (_) {
      bad.push(s);
      continue;
    }
    const key = canonicalUrl(u);
    if (seen.has(key)) {
      dup.push(u);
      continue;
    }
    seen.add(key);
    urls.push(u);
  }
  return { urls, dup, bad };
}

function isActive(t) {
  return t.status === 'pending' || t.status === 'running' || t.status === 'saving';
}

function trimHistory() {
  let excess = state.tasks.length - 30;
  if (excess <= 0) return;
  state.tasks = state.tasks.filter((t) => isActive(t) || excess-- <= 0);
}

function markFailed(task, error) {
  Object.assign(task, { status: 'failed', text: '失败', error, finishedAt: Date.now() });
}

let taskSeq = 0;

async function startBatch(raw, pageTitle, allowNoSuffix = false) {
  await hydrated;
  await requireLicense();
  const settings = await readMergeSettings();

  // 标题优先级：调用方给的（页面标题）> 从地址推断
  let fallback = cleanTitle(pageTitle);
  if (!fallback) {
    try {
      const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (t && t.title) fallback = cleanTitle(t.title);
    } catch (_) {}
  }

  await ensureOffscreen();
  // 从去重到登记之间不 await，避免两次并发提交读到同一份旧队列。
  const active = state.tasks.filter(isActive).map((t) => canonicalUrl(t.url));
  const { urls, dup, bad } = parseBatch(raw, active, allowNoSuffix);
  if (!urls.length) {
    if (dup.length) throw new Error(`这 ${dup.length} 个地址已经在队列里了`);
    if (bad.length) throw new Error('批量仅支持 m3u8，播放页或直链请单独输入');
    throw new Error('请输入地址');
  }
  // 同一毫秒内连着入队两次会撞 id，计数器保证唯一（取消是按 id 找任务的）
  const base = Date.now();
  const tasks = urls.map((url, i) => {
    const id = `mk-${base}-${taskSeq++}-${i}`;
    const title = (urls.length === 1 && fallback) ? fallback : titleFromUrl(url);
    return { id, url, title, status: 'pending', pct: 0, text: '排队中', filename: '', error: '', hint: '', startedAt: 0, finishedAt: 0 };
  });

  state.tasks.push(...tasks);
  trimHistory();
  persist();

  try {
    const res = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'mergeBatch',
      title: tasks[0].title,
      tasks: tasks.map((t) => ({ id: t.id, url: t.url, title: t.title, ...settings }))
    });
    if (!res?.ok) throw new Error(res?.error || '合并启动失败');
  } catch (e) {
    for (const t of tasks) if (t.status === 'pending') markFailed(t, e.message);
    trimHistory();
    persist();
    throw e;
  }

  return { queued: tasks.length, dup: dup.length, bad: bad.length, ids: tasks.map((t) => t.id) };
}

async function startMerge(url, pageTitle, verified = false) {
  return startBatch([url], pageTitle, verified);
}

/* 检测列表里的地址没有后缀也可能是播放列表（响应头认出来的）。
   只有确认过是 m3u8 的地址才放行无后缀合流。 */
function isVerifiedPlaylist(url) {
  if (typeFromPath(url) === 'm3u8') return true;
  const key = canonicalUrl(url);
  for (const bucket of sniffed.values()) {
    for (const item of bucket.values()) {
      if (item.type === 'm3u8' && canonicalUrl(item.url) === key) return true;
    }
  }
  return false;
}

// 从列表里删掉一个任务（连带取消它、清掉它的临时目录）
async function removeTask(id) {
  const list = state.tasks || [];
  const t = list.find((x) => x.id === id);
  if (!t) return { ok: true, removed: 0 };
  if (t.status === 'saving') return { ok: false, error: '保存中，请等待下载结束' };
  if (isActive(t)) {
    const res = await cancelTask(id);
    if (!res.ok || t.status === 'saving') return { ok: false, error: res.error || '已开始保存' };
  }
  state.tasks = (state.tasks || []).filter((x) => x.id !== id);
  persist();
  return { ok: true, removed: 1 };
}

// 只清已经结束的（完成 / 失败 / 已取消），排队中和正在跑的不动
async function clearFinishedTasks() {
  const count = state.tasks.length;
  state.tasks = state.tasks.filter(isActive);
  persist();
  return { ok: true, removed: count - state.tasks.length };
}

async function cancelTask(id) {
  const t = (state.tasks || []).find((x) => x.id === id);
  if (!t || !isActive(t)) return { ok: true };
  if (t.status === 'saving') return { ok: false, error: '已交给浏览器保存' };
  try {
    const res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'mergeCancel', id });
    if (!res?.ok) return { ok: false, error: res?.error || '无法取消，请刷新任务状态' };
  } catch (e) {
    markFailed(t, '取消失败：' + e.message);
    persist();
    throw e;
  }
  return { ok: true, status: t.status };
}

/* ---------------- 手动地址 ---------------- */

const CANDIDATE_RE = /(?:https?:)?\/\/[^\s"'\\<>()\[\]]+/gi;
const CANDIDATE_EXT = MEDIA_RE;
/* 可直接原样保存的后缀（m3u8 要合流、mpd 不合并，两者除外） */
const DIRECT_EXT = MEDIA_EXTS.filter((e) => e !== 'm3u8' && e !== 'mpd').map((e) => '.' + e);

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('请输入地址');
  const scheme = /^([a-z][\w+.-]*):/i.exec(s);
  if (scheme && !/^https?:\/\//i.test(s) && !/^(?:localhost|[\w.-]+\.[\w-]+):\d+(?:\/|$)/i.test(s)) {
    throw new Error('不支持这种协议：' + scheme[1]);
  }
  const url = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s.replace(/^\/+/, ''));
  if (url.username || url.password) throw new Error('请使用不含用户名和密码的地址');
  return url.href;
}

function extractCandidates(pageUrl, html) {
  // 页面里常见 JSON 转义：\/ 与 \u002F
  const text = html.replace(/\\\//g, '/').replace(/\\u002[fF]/g, '/').replace(/\\u0026|&amp;/gi, '&');
  const seen = new Map();
  let m;
  CANDIDATE_RE.lastIndex = 0;
  while ((m = CANDIDATE_RE.exec(text)) !== null) {
    const raw = m[0];
    if (!CANDIDATE_EXT.test(raw.split(/[?#]/, 1)[0])) continue;
    let parsed;
    try {
      parsed = new URL(raw, pageUrl);
    } catch (_) {
      continue;
    }
    const match = CANDIDATE_EXT.exec(parsed.pathname);
    if (!match || parsed.username || parsed.password) continue;
    const type = match[1].toLowerCase();
    const abs = parsed.href;
    if (!seen.has(abs)) seen.set(abs, { url: abs, type });
    if (seen.size >= 20) break;
  }
  const list = [...seen.values()];
  const rank = (x) => (x.type === 'm3u8' ? 0 : x.type === 'mpd' ? 1 : 2);
  return list.sort((a, b) => rank(a) - rank(b));
}

async function autoMerge(url, title, candidates, via, verified = false) {
  try {
    await startMerge(url, title, verified);
    return { kind: 'merge', target: url, candidates, via };
  } catch (e) {
    if (e.code !== 'LICENSE_REQUIRED') throw e;
    // 解析与复制始终免费。试用结束只展示候选，点击合并时再提示授权。
    return { kind: 'candidates', candidates: [{ url, title, type: 'm3u8' }] };
  }
}

// 没有媒体扩展名的 URL 也可能返回整个视频。解析页面时限制读取量，
// 避免把几百 MB 的响应当作 HTML 转成字符串。
async function readPage(url) {
  const signal = AbortSignal.timeout(20000);
  try {
    const res = await fetch(url, { credentials: 'include', signal });
    if (!res.ok && res.status !== 206) throw new Error('页面打开失败：HTTP ' + res.status);
    // 先看响应类型：播放列表和音视频直链都不该当成网页读。
    const header = [{ name: 'content-type', value: res.headers.get('content-type') || '' }];
    const playlistType = typeFromMime(header, true);
    if (playlistType) {
      const text = await readHead(res, 512 * 1024);
      return { playlistType, text, pageUrl: res.url || url };
    }
    const mediaType = typeFromMime(header, false);
    if (mediaType) {
      await res.body?.cancel();
      return { mediaType, pageUrl: res.url || url };
    }
    const reader = res.body?.getReader();
    if (!reader) throw new Error('页面内容为空');
    let size = 0;
    let html = '';
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8 * 1024 * 1024) {
        await reader.cancel();
        throw new Error('播放页超过 8 MB，请在页面播放后从检测列表选择媒体');
      }
      html += decoder.decode(value, { stream: true });
    }
    return { html: html + decoder.decode(), pageUrl: res.url || url };
  } catch (e) {
    if (signal.aborted) throw new Error('页面加载超时，请稍后重试');
    throw e;
  }
}

/* 直链后缀判定与落地：音频/视频格式都按原样交给浏览器下载器，
   扩展名沿用远端文件名，取不到就按域名兜底 */
function isDirectPath(pathname) {
  const p = String(pathname || '').toLowerCase();
  return DIRECT_EXT.some((e) => p.endsWith(e));
}

async function directDownload(url, pathname, extHint) {
  const remoteName = safeDecode(String(pathname || '').split('/').pop() || '');
  const filename = buildDownloadName({ url, remoteName, ext: extHint });
  const id = await chrome.downloads.download({ url, filename, saveAs: true });
  trackDownload(id, { filename });
  return { kind: 'download', filename };
}

/* 只读响应开头，读完就断开，避免把整片读进内存。 */
async function readHead(res, limit) {
  const reader = res.body && res.body.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    while (size < limit) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (text.length >= limit * 2) break;
    }
  } finally {
    try { await reader.cancel(); } catch (_) {}
  }
  return text + decoder.decode();
}

/* 单文件 DASH：Representation 直接给了整片 BaseURL、没有分片模板时，
   原样下载即可（这类 mpd 就相当于一个换了写法的直链清单）。
   分片式 DASH 需要音视频分别下载再封装，插件暂不处理。 */
function mpdDirectUrl(xml, baseUrl) {
  const body = String(xml || '').replace(/<!--[\s\S]*?-->/g, '');
  if (/<SegmentTemplate\b|<SegmentList\b/.test(body)) return null;
  let best = null;
  for (const [, attrs, inner] of body.matchAll(/<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/g)) {
    if (/<SegmentTemplate\b|<SegmentList\b/.test(inner)) continue;
    const base = /<BaseURL[^>]*>([^<]+)<\/BaseURL>/.exec(inner);
    if (!base) continue;
    const bw = Number((/\bBANDWIDTH="(\d+)"/.exec(attrs) || [])[1] || 0);
    if (!best || bw > best.bw) best = { bw, url: base[1].trim() };
  }
  if (!best) return null;
  try {
    return new URL(best.url, baseUrl).href;
  } catch (_) {
    return null;
  }
}

async function handleDash(url, xml, title) {
  const direct = mpdDirectUrl(xml, url);
  if (direct) {
    const pathname = new URL(direct).pathname;
    const type = typeFromPath(direct);
    return directDownload(direct, pathname, type && !PLAYLIST_TYPES.has(type) ? type : null);
  }
  throw new Error('这是分片式 DASH（.mpd）播放列表，暂不支持合流；请在播放页点「录制」保存');
}

async function captureFromUrl(rawUrl) {
  await hydrated;
  const parts = splitInput(rawUrl);
  if (parts.length > 1) return { kind: 'batch', ...(await startBatch(parts)) };
  const url = normalizeUrl(rawUrl);
  const pathname = new URL(url).pathname;
  const path = pathname.toLowerCase();

  // 1) 播放列表：直接合流
  if (path.endsWith('.m3u8')) {
    return autoMerge(url);
  }

  // 2) 单文件直链：交给浏览器下载器原样保存，不经过内存
  if (isDirectPath(path)) return directDownload(url, pathname);

  // 3) 当成播放页或播放列表入口：先按响应类型分流，再抓 HTML 里的流地址
  const page = await readPage(url);
  if (page.playlistType === 'm3u8') {
    if (!/^#EXTM3U/m.test(page.text.trim())) throw new Error('该地址返回的不是有效的 HLS 播放列表');
    return autoMerge(url, titleFromUrl(url), [], 'url', true);
  }
  if (page.playlistType === 'mpd') {
    return handleDash(url, page.text, titleFromUrl(url));
  }
  if (page.mediaType) {
    // 无后缀的音视频直链：按响应头补扩展名后直接保存
    return directDownload(page.pageUrl || url, pathname, page.mediaType);
  }

  const { html, pageUrl } = page;
  const pageTitle = titleFromHtml(html) || titleFromUrl(url);
  const candidates = extractCandidates(pageUrl, html).map((c) => ({ ...c, title: pageTitle }));
  if (!candidates.length) {
    // HTML 里没有：后台打开页面，等播放器自己去请求流地址
    const sniffed = await sniffPageStream(url);
    if (sniffed && sniffed.type === 'm3u8') {
      return autoMerge(sniffed.url, pageTitle, candidates, 'sniff', true);
    }
    if (sniffed && sniffed.type === 'mpd') {
      return readDash(sniffed.url, pageTitle, candidates);
    }
    throw new Error('页面里没找到可合并的流地址（m3u8），请在播放页点击播放，再从下方的检测列表里选择');
  }
  if (candidates.length === 1) {
    const only = candidates[0];
    if (only.type === 'm3u8') return autoMerge(only.url, pageTitle, candidates);
    if (only.type === 'mpd') return readDash(only.url, pageTitle, candidates);
    const onlyPath = new URL(only.url).pathname;
    if (isDirectPath(onlyPath)) return directDownload(only.url, onlyPath);
  }
  return { kind: 'candidates', candidates, pageUrl: url, pageTitle };
}

/* 页面里只找到一个 mpd 时也尝试单文件直链下载 */
async function readDash(url, pageTitle, candidates) {
  const signal = AbortSignal.timeout(20000);
  try {
    const res = await fetch(url, { credentials: 'include', signal });
    if (!res.ok) throw new Error('页面打开失败：HTTP ' + res.status);
    const xml = await readHead(res, 512 * 1024);
    return handleDash(url, xml, pageTitle);
  } catch (e) {
    if (e && /分片式 DASH/.test(e.message || '')) throw e;
    return { kind: 'candidates', candidates: candidates.filter((c) => c.type !== 'm3u8'), pageUrl: url, pageTitle };
  }
}

/* ---------------- 下载落地 ---------------- */

async function saveBlobUrl(url, filename) {
  pendingNames.set(url, filename);
  if (pendingNames.size > 40) pendingNames.delete(pendingNames.keys().next().value);
  try {
    const id = await chrome.downloads.download({ url, filename, saveAs: true });
    return { ok: true, id };
  } catch (e) {
    pendingNames.delete(url);
    const m = String((e && e.message) || e);
    if (/cancel/i.test(m)) return { ok: false, id: null }; // 用户在保存对话框点了取消，不算错误
    throw e;
  }
}

/* blob: 下载的文件名在 Chrome 159 上不再直接采纳入参的 filename：无建议时落成 GUID，
   扩展名再按 MIME 重写（空 MIME 一律 .txt）。这里在确定文件名时再建议一次，
   配合 offscreen 补的 MIME，扩展名才能保住 .ts/.mp4。 */
const pendingNames = new Map(); // blob url -> 期望文件名
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const url = pendingNames.has(item.url) ? item.url
    : (item.finalUrl && pendingNames.has(item.finalUrl) ? item.finalUrl : null);
  if (!url) { suggest(); return false; }
  const name = pendingNames.get(url);
  pendingNames.delete(url);
  suggest({ filename: name, conflictAction: 'uniquify' });
  return false;
});

/* download() 只返回下载 ID。完成或中断前，下载器仍可能读取离屏文档里的文件。
   在 session 里保留关联，SW 被唤醒后仍能处理 onChanged。 */
function trackDownload(id, meta) {
  if (!Number.isInteger(id)) throw new Error('未能启动下载');
  state.downloads[id] = meta;
  if (!meta.taskId) state.error = '';
  persist();
  checkDownload(id);
}

async function checkDownload(id, restoring = false) {
  // 小文件可能在登记前已经结束，重启时也可能错过 onChanged。
  try {
    const [item] = await chrome.downloads.search({ id });
    if (item) settleDownload(id, item.state, item.error, item.filename);
    else if (restoring) settleDownload(id, 'interrupted', '找不到下载记录');
  } catch (_) {} // 回查失败仍保留关联，等待 onChanged。
}

function releaseOutput({ taskId, recordingUrl }) {
  if (!taskId && !recordingUrl) return;
  const cleanup = taskId ? { type: 'cleanupMerge', id: taskId }
    : { type: 'cleanupRecording', url: recordingUrl };
  chrome.runtime.sendMessage({ target: 'offscreen', ...cleanup }).catch(() => {});
}

function settleDownload(id, status, error, filename) {
  const meta = state.downloads[id];
  if (!meta) return;
  // 用户可在保存对话框改名。仅保留文件名，不记录本机目录。
  if (filename) meta.filename = filename.split(/[\\/]/).pop() || meta.filename;
  if (status !== 'complete' && status !== 'interrupted') {
    if (filename) persist();
    return;
  }
  delete state.downloads[id];
  const task = state.tasks.find((t) => t.id === meta.taskId);
  if (status === 'complete') {
    state.lastSaved = meta.filename;
    if (task) Object.assign(task, {
      status: 'done', filename: meta.filename, text: '已保存：' + meta.filename + (meta.note || ''), finishedAt: Date.now()
    });
  } else if (error === 'USER_CANCELED') {
    if (task) Object.assign(task, { status: 'canceled', text: '已取消保存', finishedAt: Date.now() });
  } else {
    const reason = '下载中断，请重试' + (error ? '（' + error + '）' : '');
    if (task) markFailed(task, reason);
    else state.error = reason;
  }
  trimHistory();
  persist();
  releaseOutput(meta);
}

chrome.downloads.onChanged.addListener(async (d) => {
  if (!d.state && !d.filename) return;
  await hydrated;
  settleDownload(d.id, d.state?.current, d.error?.current, d.filename?.current);
});

async function saveOutput(msg, task) {
  const meta = task ? { taskId: task.id, filename: msg.filename, note: msg.note }
    : { recordingUrl: msg.url, filename: msg.filename };
  if (task) Object.assign(task, { status: 'saving', filename: msg.filename, text: '正在保存…' + (msg.note || '') });
  persist();
  try {
    const r = await saveBlobUrl(msg.url, msg.filename);
    if (r.ok) {
      trackDownload(r.id, meta);
      return;
    }
    if (task) Object.assign(task, { status: 'canceled', text: '已取消保存', finishedAt: Date.now() });
  } catch (e) {
    if (task) markFailed(task, '保存失败：' + e.message);
    else state.error = '保存失败：' + e.message;
  }
  persist();
  releaseOutput(meta);
}

/* ---------------- 状态汇总 ---------------- */

async function buildState(tabId) {
  await hydrated;
  let id = tabId;
  if (id == null) {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    id = t && t.id;
  }
  const bucket = sniffed.get(id) || new Map();
  // 检测到播放列表后，分片地址就不再展示：点了只会下一个碎片。
  const all = [...bucket.values()].filter((x) => x.type);
  const hasPlaylist = all.some((x) => PLAYLIST_TYPES.has(x.type));
  const streams = (hasPlaylist ? all.filter((x) => !/^(ts|m4s|aac)$/.test(x.type)) : all)
    .sort((a, b) => {
      const rank = (x) => (x.type === 'm3u8' ? 0 : x.type === 'mpd' ? 1 : DIRECT_EXT.includes('.' + x.type) ? 2 : 3);
      return rank(a) - rank(b) || b.ts - a.ts;
    });
  return {
    recording: state.recording,
    saving: Object.values(state.downloads).some((d) => !d.taskId),
    startedAt: state.startedAt,
    bytes: state.bytes,
    error: state.error,
    lastSaved: state.lastSaved,
    tasks: state.tasks || [],
    tabId: id,
    streams: streams.slice(0, 60),
    license: await getLicenseStatus()
  };
}

/* ---------------- 消息路由 ---------------- */

function fromOffscreen(msg) {
  switch (msg.type) {
    case 'progress':
      state.bytes = msg.bytes || 0;
      persistSoft();
      return;
    case 'finished':
      state.recording = false;
      state.bytes = msg.size || state.bytes;
      return saveOutput(msg);
    case 'error':
      state.error = msg.error || '录制出错';
      state.recording = false;
      persist();
      return;
    case 'task': {
      // 入队时已经登记，删除后或下载结束后不再接收旧进度。
      const t = state.tasks.find((x) => x.id === msg.task?.id);
      if (!t || !isActive(t) || t.status === 'saving') return;
      const changed = t.status !== msg.task.status;
      Object.assign(t, msg.task, { url: t.url });
      if (changed) {
        trimHistory();
        persist();
      } else {
        persistSoft();
      }
      return;
    }
    case 'mergeFinished': {
      const t = state.tasks.find((x) => x.id === msg.id);
      if (!t) return releaseOutput({ taskId: msg.id });
      if (isActive(t)) return saveOutput(msg, t);
    }
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;

  const isOffscreen = sender?.url === chrome.runtime.getURL(OFFSCREEN_URL);
  if (isOffscreen) {
    hydrated.then(() => fromOffscreen(msg));
    return false;
  }
  if (msg.target === 'offscreen') return false;

  (async () => {
    try {
      await hydrated;
      switch (msg.type) {
        case 'getState':
          sendResponse(await buildState(msg.tabId));
          break;
        case 'start':
          await requireLicense();
          await startRecording(msg);
          sendResponse({ ok: true });
          break;
        case 'stop':
          await stopRecording();
          sendResponse({ ok: true });
          break;
        case 'merge':
          sendResponse({ ok: true, ...(await startMerge(msg.url, msg.title, isVerifiedPlaylist(msg.url))) });
          break;
        case 'mergeBatch':
          sendResponse({ ok: true, ...(await startBatch(msg.text, msg.title)) });
          break;
        case 'merge/cancel':
          sendResponse(await cancelTask(msg.id));
          break;
        case 'merge/remove':
          sendResponse(await removeTask(msg.id));
          break;
        case 'merge/clear':
          sendResponse(await clearFinishedTasks());
          break;
        case 'captureUrl': {
          const r = await captureFromUrl(msg.url);
          sendResponse({ ok: true, ...r });
          break;
        }
        case 'license/status':
          sendResponse(await getLicenseStatus());
          break;
        case 'license/activate': {
          const r = await activateLicense(msg.key);
          sendResponse(r);
          break;
        }
        case 'license/clear':
          await clearLicense();
          sendResponse({ ok: true });
          break;
        case 'license/buy':
          await chrome.tabs.create({ url: LIC_BUY_URL });
          sendResponse({ ok: true });
          break;
        default:
          sendResponse({ ok: false, error: '未知消息：' + msg.type });
      }
    } catch (e) {
      const message = String((e && e.message) || e);
      const code = e && e.code ? String(e.code) : null;
      sendResponse(code ? { ok: false, error: message, code } : { ok: false, error: message });
    }
  })();
  return true;
});
