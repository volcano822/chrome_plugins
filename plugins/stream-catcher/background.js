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
  merge: { running: false, pct: 0, text: '' }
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

async function startMerge(url, pageTitle) {
  await hydrated;
  const cur = state.merge || {};
  const stale = cur.running && (!cur.startedAt || Date.now() - cur.startedAt > 5 * 60 * 1000);
  if (cur.running && !stale) throw new Error('已有合并任务在跑，等它结束（5 分钟无响应会自动解锁）');
  await ensureOffscreen();
  state.merge = { running: true, pct: 0, text: '准备中…', startedAt: Date.now() };
  persist();

  // 标题优先级：调用方给的 > 当前标签页标题 > 从流地址推断
  let title = cleanTitle(pageTitle);
  if (!title) {
    try {
      const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (t && t.title) title = cleanTitle(t.title);
    } catch (_) {}
  }
  if (!title) title = titleFromUrl(url);

  const res = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'merge',
    url,
    title,
    concurrency: await readConcurrency()
  });
  if (!res || !res.ok) {
    state.merge = { running: false, pct: 0, text: '' };
    state.error = (res && res.error) || '合并启动失败';
    persist();
  }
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
    throw new Error('页面里没找到 m3u8/mpd 地址（流可能由 JS 动态请求或需要登录）：先在该页播放，再用上面的嗅探列表');
  }
  if (candidates.length === 1 && candidates[0].type === 'm3u8') {
    await startMerge(candidates[0].url, pageTitle);
    return { kind: 'merge', target: candidates[0].url, candidates };
  }
  return { kind: 'candidates', candidates, pageUrl: url, pageTitle };
}

/* ---------------- 下载落地 ---------------- */

async function saveBlobUrl(url, filename) {
  try {
    const id = await chrome.downloads.download({ url, filename, saveAs: true });
    return { ok: true, id };
  } catch (e) {
    const m = String((e && e.message) || e);
    if (/cancel/i.test(m)) return { ok: false, id: null }; // 用户在保存对话框点了取消，不算错误
    throw e;
  }
}

/* 合并产物是从 OPFS 临时文件派生出来的 blob URL：下载真正结束（完成或中断）后
   再让 offscreen 删掉临时文件，中途不删，否则下载器读不到数据。 */
const mergeCleanup = new Map(); // downloadId -> blobUrl

chrome.downloads.onChanged.addListener((d) => {
  if (!mergeCleanup.has(d.id)) return;
  const state = d.state && d.state.current;
  if (state !== 'complete' && state !== 'interrupted') return;
  mergeCleanup.delete(d.id);
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'cleanupMerge' }).catch(() => {});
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
    merge: state.merge,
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
    case 'mergeProgress':
      state.merge = {
        running: true,
        pct: msg.pct || 0,
        text: msg.text || '',
        startedAt: (state.merge && state.merge.startedAt) || Date.now()
      };
      break;
    case 'mergeFinished':
      state.merge = { running: false, pct: 100, text: '合并完成，正在保存…' };
      saveBlobUrl(msg.url, msg.filename)
        .then((r) => {
          if (r.ok && r.id != null) mergeCleanup.set(r.id, msg.url);
          else chrome.runtime.sendMessage({ target: 'offscreen', type: 'cleanupMerge' }).catch(() => {});
          state.merge.text = r.ok ? '已保存：' + msg.filename : '已取消保存';
          if (r.ok) state.lastSaved = msg.filename;
        })
        .catch((e) => {
          state.merge.text = '保存失败：' + String((e && e.message) || e);
          chrome.runtime.sendMessage({ target: 'offscreen', type: 'cleanupMerge' }).catch(() => {});
        })
        .finally(() => { persist(); });
      break;
    case 'mergeFailed':
      state.merge = { running: false, pct: 0, text: '' };
      state.error = '合并失败：' + (msg.error || '');
      break;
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
          await startMerge(msg.url, msg.title);
          sendResponse({ ok: true });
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
