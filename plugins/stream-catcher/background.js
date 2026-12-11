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
  tasks: []
};

/** tabId -> Map<url, {url, type, ts}> */
const sniffed = new Map();

const hydrated = (async () => {
  try {
    const { appState } = await chrome.storage.session.get('appState');
    if (appState) Object.assign(state, appState, { recording: false });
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

const MEDIA_RE = /\.(m3u8|mpd|ts|m4s|mp4|m4v|webm|flv|aac|m4a|mp3)(\?.*|#.*)?$/i;

function sniff(tabId, url) {
  const m = MEDIA_RE.exec(url);
  if (!m) return;
  let bucket = sniffed.get(tabId);
  if (!bucket) sniffed.set(tabId, (bucket = new Map()));
  if (bucket.has(url)) return;
  bucket.set(url, { url, type: m[1].toLowerCase(), ts: Date.now() });
  while (bucket.size > 200) bucket.delete(bucket.keys().next().value);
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
      try { await chrome.tabs.update(tabId, { muted: true }); } catch (_) {}
    }
  } catch (_) {
    return null;
  }
  if (tabId == null) return null;
  // 标签页 id 会被复用，先清掉旧记录，免得把上一次的结果当成本次命中
  sniffed.delete(tabId);
  const started = Date.now();
  try {
    while (Date.now() - started < timeoutMs) {
      const bucket = sniffed.get(tabId);
      if (bucket) {
        for (const item of bucket.values()) {
          if (item.type === 'm3u8') return item.url;
        }
      }
      await new Promise((r) => setTimeout(r, SNIFF_POLL_MS));
    }
    return null;
  } finally {
    try { await chrome.tabs.remove(tabId); } catch (_) {}
  }
}

/* ---------------- offscreen 文档 ---------------- */

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts && contexts.length) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK', 'BLOBS'],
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
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' });
  } catch (e) {
    state.recording = false;
    state.error = '停止失败：' + String((e && e.message) || e);
    persist();
  }
}

/* 合并并发（1–8），存在 storage.local，默认 4 */
const CONC_DEFAULT = 4;

async function readConcurrency() {
  try {
    const { concurrency } = await chrome.storage.local.get('concurrency');
    const v = Math.floor(Number(concurrency));
    if (!Number.isFinite(v) || v < 1 || v > 8) return CONC_DEFAULT;
    return v;
  } catch (_) {
    return CONC_DEFAULT;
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

function parseBatch(raw, existing = []) {
  const seen = new Set(existing);
  const urls = [];
  const dup = [];
  const bad = [];
  for (const piece of String(raw || '').split(/[\s,，、;；]+/)) {
    const s = piece.trim();
    if (!s) continue;
    let u;
    try {
      u = normalizeUrl(s);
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

function activeUrls() {
  return (state.tasks || [])
    .filter((t) => t.status === 'pending' || t.status === 'running' || t.status === 'saving')
    .map((t) => canonicalUrl(t.url));
}

let taskSeq = 0;

async function startBatch(raw, pageTitle) {
  await hydrated;
  const { urls, dup, bad } = parseBatch(raw, activeUrls());
  if (!urls.length) {
    if (dup.length) throw new Error(`这 ${dup.length} 个地址已经在队列里了`);
    if (bad.length) throw new Error('地址不认识：' + bad.slice(0, 3).join(' '));
    throw new Error('请输入地址');
  }

  await ensureOffscreen();
  const conc = await readConcurrency();

  // 标题优先级：调用方给的（页面标题）> 从地址推断
  let fallback = cleanTitle(pageTitle);
  if (!fallback) {
    try {
      const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (t && t.title) fallback = cleanTitle(t.title);
    } catch (_) {}
  }

  // 同一毫秒内连着入队两次会撞 id，计数器保证唯一（取消是按 id 找任务的）
  const base = Date.now();
  const tasks = urls.map((url, i) => {
    const id = `mk-${base}-${taskSeq++}-${i}`;
    const title = (urls.length === 1 && fallback) ? fallback : titleFromUrl(url);
    return { id, url, title, status: 'pending', pct: 0, text: '排队中', filename: '', error: '', hint: '', startedAt: 0, finishedAt: 0 };
  });

  state.tasks = [...(state.tasks || []), ...tasks].slice(-30);
  persist();

  const res = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'mergeBatch',
    title: tasks[0].title,
    tasks: tasks.map((t) => ({ id: t.id, url: t.url, title: t.title, concurrency: conc }))
  });
  if (!res || !res.ok) {
    state.error = (res && res.error) || '合并启动失败';
    state.tasks = state.tasks.map((t) => (tasks.some((x) => x.id === t.id) ? { ...t, status: 'failed', text: '失败', error: state.error } : t));
    persist();
    throw new Error(state.error);
  }

  return { queued: tasks.length, dup: dup.length, bad: bad.length, ids: tasks.map((t) => t.id) };
}

async function startMerge(url, pageTitle) {
  return startBatch(url, pageTitle);
}

// 从列表里删掉一个任务（连带取消它、清掉它的临时目录）
async function removeTask(id) {
  const list = state.tasks || [];
  const t = list.find((x) => x.id === id);
  if (!t) return { ok: true, removed: 0 };
  if (t.status === 'pending' || t.status === 'running' || t.status === 'saving') {
    await cancelTask(id).catch(() => {});
  }
  state.tasks = (state.tasks || []).filter((x) => x.id !== id);
  persist();
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'cleanupMerge', id }).catch(() => {});
  return { ok: true, removed: 1 };
}

// 只清已经结束的（完成 / 失败 / 已取消），排队中和正在跑的不动
async function clearFinishedTasks() {
  const list = state.tasks || [];
  const keep = [];
  const dropped = [];
  for (const t of list) {
    if (t.status === 'done' || t.status === 'failed' || t.status === 'canceled') dropped.push(t.id);
    else keep.push(t);
  }
  state.tasks = keep;
  persist();
  for (const id of dropped) {
    chrome.runtime.sendMessage({ target: 'offscreen', type: 'cleanupMerge', id }).catch(() => {});
  }
  return { ok: true, removed: dropped.length };
}

async function cancelTask(id) {
  const t = (state.tasks || []).find((x) => x.id === id);
  if (!t) return { ok: true };
  if (t.status === 'pending') {
    t.status = 'canceled';
    t.text = '已取消';
    t.finishedAt = Date.now();
  } else if (t.status === 'running' || t.status === 'saving') {
    t.text = '正在取消…';
  }
  persist();
  try {
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'mergeCancel', id });
  } catch (_) {}
  return { ok: true, status: t.status };
}

/* ---------------- 手动地址 ---------------- */

const CANDIDATE_RE = /(?:https?:)?\/\/[^\s"'\\<>()\[\]]+?\.(m3u8|mpd|mp4|webm|flv)(\?[^\s"'\\<>()\[\]]*)?/gi;
const DIRECT_EXT = ['.mp4', '.webm', '.flv', '.ts', '.m4s', '.m4v'];

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('请输入地址');
  if (/^(blob|javascript|data|file):/i.test(s)) throw new Error('不支持这种协议：' + s.split(':')[0]);
  return /^https?:\/\//i.test(s) ? s : 'https://' + s.replace(/^\/+/, '');
}

function extractCandidates(pageUrl, html) {
  // 页面里常见 JSON 转义：\/ 与 \u002F
  const text = html.replace(/\\\//g, '/').replace(/\\u002[fF]/g, '/');
  const seen = new Map();
  let m;
  CANDIDATE_RE.lastIndex = 0;
  while ((m = CANDIDATE_RE.exec(text)) !== null) {
    let raw = m[0];
    if (raw.startsWith('//')) raw = 'https:' + raw;
    let abs;
    try {
      abs = new URL(raw, pageUrl).href;
    } catch (_) {
      continue;
    }
    const type = m[1].toLowerCase();
    if (!seen.has(abs)) seen.set(abs, { url: abs, type });
    if (seen.size >= 20) break;
  }
  const list = [...seen.values()];
  const rank = (x) => (x.type === 'm3u8' ? 0 : x.type === 'mpd' ? 1 : 2);
  return list.sort((a, b) => rank(a) - rank(b));
}

async function captureFromUrl(rawUrl) {
  await hydrated;
  const url = normalizeUrl(rawUrl);
  const path = new URL(url).pathname.toLowerCase();

  // 1) 播放列表：直接合流
  if (path.endsWith('.m3u8')) {
    await startMerge(url, titleFromUrl(url));
    return { kind: 'merge', target: url };
  }

  // 2) 单文件直链：交给浏览器下载器，不经过内存
  if (DIRECT_EXT.some((e) => path.endsWith(e))) {
    const remoteName = decodeURIComponent(path.split('/').pop() || '');
    const filename = buildDownloadName({ url, remoteName });
    await chrome.downloads.download({ url, filename, saveAs: true });
    state.lastSaved = filename;
    persist();
    return { kind: 'download', filename };
  }

  // 3) 当成播放页：抓 HTML 里出现的流地址
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) throw new Error('页面打开失败：HTTP ' + res.status);
  const html = await res.text();
  const pageTitle = titleFromHtml(html) || titleFromUrl(url);
  const candidates = extractCandidates(url, html).map((c) => ({ ...c, title: pageTitle }));
  if (!candidates.length) {
    // HTML 里没有：后台打开页面，等播放器自己去请求流地址
    const sniffedUrl = await sniffPageStream(url);
    if (sniffedUrl) {
      await startMerge(sniffedUrl, pageTitle);
      return { kind: 'merge', target: sniffedUrl, via: 'sniff', candidates };
    }
    throw new Error(`页面里没找到 m3u8 地址（已在后台打开该页嗅探 ${Math.max(1, Math.round(SNIFF_TIMEOUT_MS / 1000))} 秒）：若流要点击播放才加载，请在该页播放后再从上面的嗅探列表里合并`);
  }
  if (candidates.length === 1 && candidates[0].type === 'm3u8') {
    await startMerge(candidates[0].url, pageTitle);
    return { kind: 'merge', target: candidates[0].url, candidates };
  }
  return { kind: 'candidates', candidates, pageUrl: url, pageTitle };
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

/* 合并产物是从 OPFS 临时文件派生出来的 blob URL：下载真正结束（完成或中断）后
   再让 offscreen 删掉临时文件，中途不删，否则下载器读不到数据。 */
const mergeCleanup = new Map(); // downloadId -> blobUrl

chrome.downloads.onChanged.addListener((d) => {
  if (!mergeCleanup.has(d.id)) return;
  const state = d.state && d.state.current;
  if (state !== 'complete' && state !== 'interrupted') return;
  const meta = mergeCleanup.get(d.id);
  mergeCleanup.delete(d.id);
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'cleanupMerge', id: meta && meta.id }).catch(() => {});
});

/* ---------------- 状态汇总 ---------------- */

async function buildState(tabId) {
  await hydrated;
  let id = tabId;
  if (id == null) {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    id = t && t.id;
  }
  const bucket = sniffed.get(id) || new Map();
  const streams = [...bucket.values()].sort((a, b) => {
    const rank = (x) => (x.type === 'm3u8' ? 0 : x.type === 'mpd' ? 1 : 2);
    return rank(a) - rank(b) || b.ts - a.ts;
  });
  return {
    recording: state.recording,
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
      break;
    case 'mime':
      break;
    case 'finished':
      state.recording = false;
      state.bytes = msg.size || state.bytes;
      saveBlobUrl(msg.url, msg.filename)
        .then((r) => { if (r.ok) state.lastSaved = msg.filename; })
        .catch((e) => { state.error = '保存失败：' + String((e && e.message) || e); })
        .finally(() => { persist(); });
      break;
    case 'error':
      state.error = msg.error || '录制出错';
      state.recording = false;
      break;
    case 'task': {
      const t = msg.task || {};
      const list = state.tasks || (state.tasks = []);
      const i = list.findIndex((x) => x.id === t.id);
      if (i >= 0) list[i] = { ...list[i], ...t, url: list[i].url || t.url };
      else list.push({ ...t });
      if (list.length > 30) state.tasks = list.slice(-30);
      persistSoft();
      break;
    }
    case 'mergeFinished': {
      const t = (state.tasks || []).find((x) => x.id === msg.id);
      if (t) t.text = '正在保存…';
      saveBlobUrl(msg.url, msg.filename)
        .then((r) => {
          if (t) {
            t.filename = msg.filename;
            t.status = r.ok ? 'done' : 'canceled';
            t.text = r.ok ? '已保存：' + msg.filename : '已取消保存';
          }
          if (r.ok && r.id != null) {
            mergeCleanup.set(r.id, { id: msg.id, url: msg.url });
            state.lastSaved = msg.filename;
          } else {
            chrome.runtime.sendMessage({ target: 'offscreen', type: 'cleanupMerge', id: msg.id }).catch(() => {});
          }
        })
        .catch((e) => {
          if (t) { t.status = 'failed'; t.text = '保存失败'; t.error = String((e && e.message) || e); }
          chrome.runtime.sendMessage({ target: 'offscreen', type: 'cleanupMerge', id: msg.id }).catch(() => {});
        })
        .finally(() => { persist(); });
      break;
    }
    default:
      break;
  }
  persist();
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;

  const isOffscreen = sender && sender.url && sender.url.endsWith(OFFSCREEN_URL);
  if (isOffscreen) {
    fromOffscreen(msg);
    return false;
  }
  if (msg.target === 'offscreen') return false;

  (async () => {
    try {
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
          await requireLicense();
          sendResponse({ ok: true, ...(await startMerge(msg.url, msg.title)) });
          break;
        case 'mergeBatch':
          await requireLicense();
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
