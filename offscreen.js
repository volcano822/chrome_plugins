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
let merging = false;
let finishing = false;
let captureHint = '';
let mergeHint = '';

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
      } else if (msg.type === 'merge') {
        if (merging) throw new Error('已有合并任务在跑');
        if (msg.title) pageTitle = msg.title;
        mergeHls(msg.url).catch((e) => post({ type: 'mergeFailed', error: String((e && e.message) || e) }));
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

async function fetchBytes(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { credentials: 'include' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return new Uint8Array(await r.arrayBuffer());
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw new Error(`${url} 拉取失败：${(last && last.message) || last}`);
}

async function fetchText(url) {
  return new TextDecoder('utf-8').decode(await fetchBytes(url));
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

async function decryptSegment(data, seg) {
  if (seg.key.method !== 'AES-128') throw new Error('不支持的 HLS 加密方式：' + seg.key.method);
  if (!seg.key.uri) throw new Error('EXT-X-KEY 缺少 URI');
  if (!keyCache.has(seg.key.uri)) keyCache.set(seg.key.uri, await fetchBytes(seg.key.uri));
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

async function resolvePlaylist(url) {
  mergeHint = '';
  let mediaUrl = url;
  let text = await fetchText(url);

  if (text.includes('#EXT-X-STREAM-INF')) {
    const variants = parseMaster(text, url);
    if (!variants.length) throw new Error('master playlist 里没解析出清晰度分支');
    mediaUrl = variants[0].url;
    if (variants[0].resH) mergeHint = `${variants[0].resH}p`;
    text = await fetchText(mediaUrl);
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
  return { segments, mapUri, container: mapUri ? 'mp4' : 'ts' };
}

async function pool(items, worker, limit) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

async function mergeHls(url) {
  merging = true;
  try {
    post({ type: 'mergeProgress', pct: 0, text: '读取播放列表…' });
    const { segments, mapUri, container } = await resolvePlaylist(url);

    const parts = new Array(segments.length);
    let done = 0;
    await pool(
      segments.map((s, i) => i),
      async (i) => {
        let data = await fetchBytes(segments[i].url);
        if (segments[i].key) data = await decryptSegment(data, segments[i]);
        parts[i] = data;
        done++;
        post({
          type: 'mergeProgress',
          pct: Math.round((done / segments.length) * 100),
          text: `${done}/${segments.length} 分片 · ${segments.length ? Math.round((done / segments.length) * 100) : 0}%`
        });
      },
      4
    );

    const head = mapUri ? [await fetchBytes(mapUri)] : [];
    const blob = new Blob([...head, ...parts], {
      type: container === 'mp4' ? 'video/mp4' : 'video/mp2t'
    });
    const filename = buildFilename({ title: pageTitle, ext: container, hint: mergeHint });
    const blobUrl = URL.createObjectURL(blob);
    blobUrls.push(blobUrl);
    post({ type: 'mergeProgress', pct: 100, text: '拼接完成，正在保存…' });
    post({ type: 'mergeFinished', url: blobUrl, size: blob.size, filename });
    revokeOld();
  } finally {
    merging = false;
  }
}
