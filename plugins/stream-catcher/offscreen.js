/* 视频流抓取器 · offscreen 文档
 * 两种能力：
 *  1) 录制：tabCapture 流 -> MediaRecorder，浏览器在解码层把任意分片流拼好，停止时生成单个文件。
 *  2) 合并：直接下载 HLS 播放列表里的分片字节（含 AES-128 解密），按顺序拼接成一个文件。
 * 说明：Chrome 的 service worker 里没有 URL.createObjectURL，所以所有 Blob 都在这里生成 URL。
 */

let recorder = null;
let chunks = [];
let bytes = 0;
let stream = null;
let audioCtx = null;
let pageTitle = 'page';
let blobUrls = [];
let lastReport = 0;
let finishing = false;
let captureHint = '';

/* 合并并发：默认 4，允许 1–8。调低更省内存，调高更快。 */
const CONC_DEFAULT = 4;
const CONC_MIN = 1;
const CONC_MAX = 8;
/* 合并临时目录（OPFS 内），格式：<root>/stream-catcher-merge/ */
const MERGE_DIR = 'stream-catcher-merge';

/* ---------------- 与 SW 通信 ---------------- */

function post(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  (async () => {
    try {
      if (msg.type === 'start') {
        await startCapture(msg);
        sendResponse({ ok: true });
      } else if (msg.type === 'stop') {
        await stopCapture();
        sendResponse({ ok: true });
      } else if (msg.type === 'mergeBatch') {
        if (msg.title) pageTitle = msg.title;
        enqueueTasks(Array.isArray(msg.tasks) ? msg.tasks : []);
        sendResponse({ ok: true });
      } else if (msg.type === 'merge') {
        // 单条入队（页面检测列表里的「下载并合并」仍走这里）
        if (msg.title) pageTitle = msg.title;
        enqueueTasks([{ id: msg.id || 'mk-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7), url: msg.url, title: msg.title, concurrency: msg.concurrency }]);
        sendResponse({ ok: true });
      } else if (msg.type === 'mergeCancel') {
        cancelTask(msg.id);
        sendResponse({ ok: true });
      } else if (msg.type === 'cleanupMerge') {
        cleanupMerge(msg.id).catch(() => {});
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: '未知类型：' + msg.type });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();
  return true;
});

/* ---------------- 工具 ---------------- */

function extOf(mime) {
  if (/mp4/i.test(mime)) return 'mp4';
  return 'webm';
}

function pickMime(pref) {
  const table = {
    mp4: [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4;codecs=h264,aac',
      'video/mp4;codecs=avc1',
      'video/mp4'
    ],
    vp9: ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'],
    vp8: ['video/webm;codecs=vp8,opus', 'video/webm']
  };
  const list = table[pref] || table.vp9;
  for (const m of list) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch (_) {}
  }
  return '';
}

/* ---------------- 录制 ---------------- */

async function startCapture({ streamId, mimeType, bitrate, title }) {
  if (recorder) throw new Error('已在录制中');
  pageTitle = title || 'page';

  const base = { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } };
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: base, video: base });
  } catch (_) {
    // 个别标签页没有音频轨道，退化成纯视频录制
    stream = await navigator.mediaDevices.getUserMedia({ video: base });
  }

  // 实际输出分辨率（tabCapture 跟随标签页，不会缩放）
  try {
    const track = stream.getVideoTracks()[0];
    const st = (track && track.getSettings && track.getSettings()) || {};
    captureHint = st.height ? `${st.height}p` : '';
  } catch (_) {
    captureHint = '';
  }

  // 抓到音频轨道会让标签页静音，这里把声音再接回输出，用户照常能听见
  try {
    audioCtx = new AudioContext();
    audioCtx.createMediaStreamSource(stream).connect(audioCtx.destination);
    if (audioCtx.state === 'suspended') await audioCtx.resume();
  } catch (_) {}

  const picked = pickMime(mimeType);
  const opts = { videoBitsPerSecond: Number(bitrate) || 8000000, audioBitsPerSecond: 128000 };
  if (picked) opts.mimeType = picked;

  recorder = new MediaRecorder(stream, opts);
  chunks = [];
  bytes = 0;
  lastReport = 0;

  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size) {
      chunks.push(e.data);
      bytes += e.data.size;
      const now = Date.now();
      if (now - lastReport > 500) {
        lastReport = now;
        post({ type: 'progress', bytes });
      }
    }
  };
  recorder.onerror = (e) => {
    const err = (e && e.error && e.error.name) || 'UnknownError';
    post({ type: 'error', error: '录制出错：' + err });
    cleanup();
  };
  recorder.onstop = () => { finish().catch((e) => post({ type: 'error', error: String((e && e.message) || e) })); };

  recorder.start(1000);
  post({ type: 'mime', mimeType: recorder.mimeType });
}

async function stopCapture() {
  if (!recorder) return;
  if (recorder.state !== 'inactive') {
    recorder.stop(); // onstop 里收尾
  } else {
    await finish();
  }
}

async function finish() {
  if (finishing) return;
  finishing = true;
  try {
    const type = (recorder && recorder.mimeType) || 'video/webm';
    const blob = new Blob(chunks, { type });
    const filename = buildFilename({ title: pageTitle, ext: extOf(type), hint: captureHint });
    chunks = [];
    cleanup();

    const url = URL.createObjectURL(blob);
    blobUrls.push(url);
    post({ type: 'finished', url, size: blob.size, filename });
    revokeOld();
  } finally {
    finishing = false;
  }
}

function cleanup() {
  try { if (stream) stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
  stream = null;
  try { if (audioCtx) audioCtx.close(); } catch (_) {}
  audioCtx = null;
  recorder = null;
}

function revokeOld() {
  while (blobUrls.length > 5) {
    const u = blobUrls.shift();
    try { URL.revokeObjectURL(u); } catch (_) {}
  }
}

/* ---------------- HLS 分片合并 ---------------- */

function absUrl(u, base) {
  try { return new URL(u, base).href; } catch (_) { return u; }
}

function attr(line, name) {
  const m = new RegExp(name + '=("[^"]*"|[^,]*)').exec(line);
  return m ? m[1].replace(/^"|"$/g, '').trim() : null;
}

function abortError() {
  const e = new Error('已取消');
  e.name = 'AbortError';
  return e;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError();
}

async function fetchBytes(url, signal, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    throwIfAborted(signal);
    try {
      const r = await fetch(url, { credentials: 'include', signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return new Uint8Array(await r.arrayBuffer());
    } catch (e) {
      if ((e && e.name) === 'AbortError') throw abortError();
      last = e;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw new Error(`${url} 拉取失败：${(last && last.message) || last}`);
}

async function fetchText(url, signal) {
  return new TextDecoder('utf-8').decode(await fetchBytes(url, signal));
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function seqIv(seq) {
  const iv = new Uint8Array(16);
  let n = Number(seq) || 0;
  for (let i = 15; i >= 0 && n > 0; i--) {
    iv[i] = n & 0xff;
    n = Math.floor(n / 256);
  }
  return iv;
}

const keyCache = new Map();

async function decryptSegment(data, seg, signal) {
  if (seg.key.method !== 'AES-128') throw new Error('不支持的 HLS 加密方式：' + seg.key.method);
  if (!seg.key.uri) throw new Error('EXT-X-KEY 缺少 URI');
  if (!keyCache.has(seg.key.uri)) keyCache.set(seg.key.uri, await fetchBytes(seg.key.uri, signal));
  const keyBytes = keyCache.get(seg.key.uri);
  const iv = seg.key.iv ? hexToBytes(seg.key.iv.replace(/^0[xX]/, '')) : seqIv(seg.seq);
  const ck = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, ck, data);
  return new Uint8Array(plain);
}

function parseMaster(text, base) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
    const bw = /BANDWIDTH=(\d+)/.exec(line);
    const res = /RESOLUTION=(\d+)x(\d+)/.exec(line);
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
    if (j < lines.length) {
      variants.push({
        bw: bw ? Number(bw[1]) : 0,
        resH: res ? Number(res[2]) : 0,
        url: absUrl(lines[j].trim(), base)
      });
    }
  }
  return variants.sort((a, b) => b.bw - a.bw);
}

async function resolvePlaylist(url, signal) {
  let hint = '';
  let mediaUrl = url;
  let text = await fetchText(url, signal);

  if (text.includes('#EXT-X-STREAM-INF')) {
    const variants = parseMaster(text, url);
    if (!variants.length) throw new Error('master playlist 里没解析出清晰度分支');
    mediaUrl = variants[0].url;
    if (variants[0].resH) hint = `${variants[0].resH}p`;
    text = await fetchText(mediaUrl, signal);
    if (text.includes('#EXT-X-STREAM-INF')) throw new Error('不支持嵌套的 master playlist');
  }
  if (text.includes('#EXT-X-ENDLIST') === false && !text.includes('#EXTINF')) {
    throw new Error('播放列表未包含分片列表');
  }

  const lines = text.split(/\r?\n/);
  const seqMatch = /#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text);
  let seq = seqMatch ? Number(seqMatch[1]) : 0;

  let mapUri = null;
  let currentKey = null;
  const segments = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MAP:')) {
      const uri = attr(line, 'URI');
      if (uri) mapUri = absUrl(uri, mediaUrl);
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const method = (attr(line, 'METHOD') || 'NONE').toUpperCase();
      if (method === 'NONE') {
        currentKey = null;
      } else {
        const uri = attr(line, 'URI');
        currentKey = { method, uri: uri ? absUrl(uri, mediaUrl) : null, iv: attr(line, 'IV') };
      }
    } else if (!line.startsWith('#')) {
      segments.push({
        url: absUrl(line, mediaUrl),
        seq: seq++,
        key: currentKey ? { ...currentKey } : null
      });
    }
  }

  if (/#EXT-X-BYTERANGE/.test(text)) {
    throw new Error('该播放列表使用 EXT-X-BYTERANGE（单文件切片），请改用「录制」模式');
  }
  if (!segments.length) throw new Error('没有可下载的分片（直播流请改用「录制」模式）');
  return { segments, mapUri, container: mapUri ? 'mp4' : 'ts', hint };
}

async function pool(items, worker, limit) {
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

/* ---------------- OPFS 暂存 ---------------- */
/* 分片不再攒在内存里：每片下完就落进 OPFS 的临时文件，最后按序号流式拼成一个
   File（不读进内存），再把 blob URL 交给下载器。800 MB 实测峰值内存约 500 MB
   （全量 ArrayBuffer 版本是 1821 MB）。 */

function clampConc(n) {
  const v = Math.floor(Number(n));
  if (!Number.isFinite(v)) return CONC_DEFAULT;
  return Math.min(CONC_MAX, Math.max(CONC_MIN, v));
}

async function opfsRoot() {
  try {
    if (!navigator.storage || !navigator.storage.getDirectory) return null;
    return await navigator.storage.getDirectory();
  } catch (_) {
    return null;
  }
}

function partName(i) {
  return 'p' + String(i).padStart(6, '0') + '.bin';
}

async function freshMergeDir(root) {
  try { await root.removeEntry(MERGE_DIR, { recursive: true }); } catch (_) {}
  return root.getDirectoryHandle(MERGE_DIR, { create: true });
}

async function writePart(dir, index, data) {
  const fh = await dir.getFileHandle(partName(index), { create: true });
  const w = await fh.createWritable();
  try {
    await w.write(data);
  } finally {
    await w.close();
  }
}

/* 顺序把各片 pipeTo 进同一个 writable：按块搬运，边写边删，内存只有几十 KB 缓冲 */
async function concatParts(dir, count, ext) {
  const out = await dir.getFileHandle('merged.' + ext, { create: true });
  const w = await out.createWritable();
  let size = 0;
  try {
    for (let i = 0; i < count; i++) {
      const name = partName(i);
      const file = await (await dir.getFileHandle(name)).getFile();
      size += file.size;
      await file.stream().pipeTo(w, { preventClose: true });
      try { await dir.removeEntry(name); } catch (_) {}
    }
  } finally {
    await w.close();
  }
  const file = await out.getFile();
  return { file, size };
}

/* ---------------- 任务队列（串行执行） ---------------- */
/* 一次可以排多个地址，但同一时刻只跑一个合并：分片下载本身就吃带宽，串行也让
   进度、取消、临时目录的生命周期都变得可预测。每个任务有独立的 id 和 OPFS 子目录，
   上一单的产物还在等下载时，不会被下一单清掉。 */

const queue = [];
let pumping = false;
let currentTask = null;
const taskBlobUrls = new Map(); // taskId -> blobUrl（等下载结束才释放）
const usedNames = new Set();
let mergeBase = null;

function postTask(t) {
  post({
    type: 'task',
    task: {
      id: t.id,
      url: t.url,
      title: t.title || '',
      status: t.status,
      pct: t.pct || 0,
      text: t.text || '',
      filename: t.filename || '',
      error: t.error || '',
      hint: t.hint || '',
      startedAt: t.startedAt || 0,
      finishedAt: t.finishedAt || 0
    }
  });
}

async function baseDir() {
  if (mergeBase) return mergeBase;
  const root = await opfsRoot();
  if (!root) return null;
  try {
    const base = await root.getDirectoryHandle(MERGE_DIR, { create: true });
    // 上次异常退出留下的残留，进队列时统一清掉
    for await (const name of base.keys()) {
      try { await base.removeEntry(name, { recursive: true }); } catch (_) {}
    }
    mergeBase = base;
    return base;
  } catch (_) {
    return null;
  }
}

async function cleanupTaskDir(id) {
  if (!mergeBase || !id) return;
  try { await mergeBase.removeEntry(id, { recursive: true }); } catch (_) {}
}

async function cleanupMerge(id) {
  if (id && taskBlobUrls.has(id)) {
    try { URL.revokeObjectURL(taskBlobUrls.get(id)); } catch (_) {}
    taskBlobUrls.delete(id);
  }
  await cleanupTaskDir(id);
}

function fmtMB(n) {
  if (!n) return '0 MB';
  return (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB';
}

/* 同一次运行里重名时补 -2、-3，避免两单落到同一个文件名 */
function uniqueName(name) {
  if (!usedNames.has(name)) { usedNames.add(name); return name; }
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let i = 2;
  let out = `${stem}-${i}${ext}`;
  while (usedNames.has(out)) { i++; out = `${stem}-${i}${ext}`; }
  usedNames.add(out);
  return out;
}

async function runTask(t) {
  t.status = 'running';
  t.startedAt = Date.now();
  t.pct = 0;
  t.text = '读取播放列表…';
  postTask(t);

  const conc = clampConc(t.concurrency);
  const { segments, mapUri, container, hint } = await resolvePlaylist(t.url, t.signal);
  t.hint = hint || '';

  const base = await baseDir();
  let dir = null;
  if (base) {
    try { dir = await base.getDirectoryHandle(t.id, { create: true }); } catch (_) { dir = null; }
  }
  if (!dir) {
    t.text = '暂存不可用，改用内存合并（大文件可能吃内存）';
    postTask(t);
  }

  const count = segments.length + (mapUri ? 1 : 0);
  let done = 0;
  let gotBytes = 0;
  let lastTick = 0;
  const tick = (force) => {
    const now = Date.now();
    if (!force && now - lastTick < 250) return;
    lastTick = now;
    t.pct = count ? Math.round((done / count) * 100) : 0;
    t.text = `${done}/${count} 分片 · ${fmtMB(gotBytes)} · ${t.pct}%`;
    postTask(t);
  };

  // EXT-X-MAP 初始化段固定占 0 号位
  let head = null;
  if (mapUri) {
    head = await fetchBytes(mapUri, t.signal);
    gotBytes += head.byteLength;
    if (dir) await writePart(dir, 0, head);
    done++;
    tick(true);
  }

  const memoryParts = dir ? null : new Array(segments.length);
  const offset = mapUri ? 1 : 0;

  await pool(
    segments.map((_, i) => i),
    async (i) => {
      throwIfAborted(t.signal);
      let data = await fetchBytes(segments[i].url, t.signal);
      if (segments[i].key) data = await decryptSegment(data, segments[i], t.signal);
      gotBytes += data.byteLength;
      if (dir) await writePart(dir, i + offset, data);
      else memoryParts[i] = data;
      done++;
      tick(false);
    },
    conc
  );
  throwIfAborted(t.signal);
  tick(true);

  const filename = uniqueName(buildFilename({ title: t.title || pageTitle, ext: container, hint: t.hint }));
  const type = container === 'mp4' ? 'video/mp4' : 'video/mp2t';

  let file;
  if (dir) {
    const out = await concatParts(dir, count, container);
    /* OPFS 取回的 File 没有 MIME，而 blob: 下载的扩展名由 MIME 决定：空 MIME 一律被改成 .txt。
       这里用同一份数据再包一层带类型的 Blob（Blob 构造只引用底层数据，不会把内容读进内存），
       扩展名再由 background 的 downloads.onDeterminingFilename 建议回 .ts/.mp4。 */
    file = new Blob([out.file], { type });
    t.text = `拼接完成 · ${fmtMB(out.size)}，正在保存…`;
  } else {
    file = new Blob([...(head ? [head] : []), ...memoryParts], { type });
    t.text = '拼接完成，正在保存…';
  }
  t.pct = 100;
  postTask(t);

  const blobUrl = URL.createObjectURL(file);
  taskBlobUrls.set(t.id, blobUrl);
  blobUrls.push(blobUrl);
  t.status = 'saving';
  t.filename = filename;
  t.finishedAt = Date.now();
  postTask(t);
  post({ type: 'mergeFinished', id: t.id, url: blobUrl, size: file.size, filename });
  revokeOld();
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length) {
      const t = queue.shift();
      if (t.canceled) continue;
      currentTask = t;
      t.abort = new AbortController();
      t.signal = t.abort.signal;
      try {
        await runTask(t);
      } catch (e) {
        if (t.canceled || (e && e.name) === 'AbortError') {
          t.status = 'canceled';
          t.text = '已取消';
          t.error = '';
        } else {
          t.status = 'failed';
          t.text = '失败';
          t.error = String((e && e.message) || e);
        }
        t.finishedAt = Date.now();
        await cleanupTaskDir(t.id);
        postTask(t);
      } finally {
        currentTask = null;
        t.abort = null;
        t.signal = null;
      }
    }
  } finally {
    pumping = false;
  }
}

function enqueueTasks(list) {
  for (const raw of list) {
    if (!raw || !raw.id || !raw.url) continue;
    const t = {
      id: String(raw.id),
      url: String(raw.url),
      title: raw.title || pageTitle,
      concurrency: raw.concurrency,
      status: 'pending',
      pct: 0,
      text: '排队中',
      canceled: false
    };
    queue.push(t);
    postTask(t);
  }
  pump();
}

function cancelTask(id) {
  const i = queue.findIndex((x) => x.id === id);
  if (i >= 0) {
    const [t] = queue.splice(i, 1);
    t.canceled = true;
    t.status = 'canceled';
    t.text = '已取消';
    t.finishedAt = Date.now();
    postTask(t);
    return;
  }
  if (currentTask && currentTask.id === id) {
    currentTask.canceled = true;
    currentTask.text = '正在取消…';
    postTask(currentTask);
    try { if (currentTask.abort) currentTask.abort.abort(); } catch (_) {}
    return;
  }
  post({ type: 'task', task: { id, status: 'canceled', text: '已取消' } });
}
