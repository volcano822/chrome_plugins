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
  let pendingDur = 0;
  let pendingDisc = false;
  const segments = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF:')) {
      const d = parseFloat(line.slice(8));
      pendingDur = Number.isFinite(d) && d > 0 ? d : 0;
    } else if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      pendingDisc = true;
    } else if (line.startsWith('#EXT-X-MAP:')) {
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
        key: currentKey ? { ...currentKey } : null,
        dur: pendingDur,
        disc: pendingDisc
      });
      pendingDur = 0;
      pendingDisc = false;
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

/* ---------------- TS 时间戳重写（合并分片） ---------------- */
/* 为什么需要这一步：站点下发的 HLS 分片常常各自从 0 开始计时（同一集由不同任务/不同
   CDN 切片编码，每片重新起算），直接按字节拼接后容器时间轴会塌缩成单片段的长度。
   实测一例：47:32 的成片被 ffprobe 报成 16.48s，码率 197Mbps，还夹着 3 处 DTS 回退，
   播放器进度条乱跳。这里在合并时逐片把 PTS/DTS/PCR 平移到一条累计时间轴上，并把
   continuity counter 连续化；同时用 SPS/PPS 签名识别「异源分片」（分辨率与编码参数
   都不同的贴片广告），按安全比例跳过。 */

const TS_PKT = 188;
const TS_MOD = 8589934592; // 2^33：PTS/DTS/PCR 的 base 都是 33 位
const TS_GAP = 3600; // 40ms，等于 25fps 的一帧，作为分片衔接的最小间隔
const CC_PIDS = new Map();

/* 5 字节 33 位时间戳：4+3+15+15 编码，JS 位运算只有 32 位，这里全部用算术 */
function readTs33(b, o) {
  return (
    ((b[o] & 0x0e) >> 1) * 0x40000000 +
    b[o + 1] * 0x400000 +
    ((b[o + 2] >> 1) & 0x7f) * 0x8000 +
    b[o + 3] * 0x80 +
    ((b[o + 4] >> 1) & 0x7f)
  );
}

function writeTs33(b, o, v) {
  const x = (v % TS_MOD + TS_MOD) % TS_MOD;
  b[o] = (b[o] & 0xf1) | ((Math.floor(x / 0x40000000) & 0x07) << 1);
  b[o + 1] = Math.floor(x / 0x400000) & 0xff;
  b[o + 2] = (b[o + 2] & 0x01) | ((Math.floor(x / 0x8000) & 0x7f) << 1);
  b[o + 3] = Math.floor(x / 0x80) & 0xff;
  b[o + 4] = (b[o + 4] & 0x01) | ((x & 0x7f) << 1);
}

/* 极小 bit reader，只为从 SPS 里取宽高 */
function ue(br, b) {
  let z = 0;
  while (br.p < b.length * 8) {
    const bit = (b[br.p >> 3] >> (7 - (br.p & 7))) & 1;
    br.p++;
    if (bit) break;
    if (++z > 31) return 0;
  }
  let v = 0;
  for (let i = 0; i < z; i++) {
    v = v * 2 + ((b[br.p >> 3] >> (7 - (br.p & 7))) & 1);
    br.p++;
  }
  return (1 << z) - 1 + v;
}

const HIGH_PROFILES = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];

/* 有符号 exp-Golomb，只给 scaling list 用 */
function se(br, b) {
  const v = ue(br, b);
  return v & 1 ? -((v + 1) >> 1) : v >> 1;
}

function scalingList(br, b, size) {
  let lastScale = 8;
  let nextScale = 8;
  for (let j = 0; j < size; j++) {
    if (nextScale !== 0) nextScale = (lastScale + se(br, b) + 256) % 256;
    if (nextScale !== 0) lastScale = nextScale;
    else lastScale = lastScale;
  }
}

/* 从裸 SPS（已去掉起始码与防竞争字节）解出宽高；解析失败返回 null，不影响合并 */
function spsDims(raw) {
  try {
    // 去掉防竞争字节 00 00 03 -> 00 00
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === 0 && raw[i + 1] === 0 && raw[i + 2] === 3) { out.push(0, 0); i += 2; }
      else out.push(raw[i]);
    }
    const b = out;
    const br = { p: 0 };
    const prof = b[0];
    br.p = 24; // profile_idc / constraint flags / level_idc
    ue(br, b); // seq_parameter_set_id
    if (HIGH_PROFILES.includes(prof)) {
      const chroma = ue(br, b);
      if (chroma === 3) br.p += 1;
      ue(br, b); // bit_depth_luma_minus8
      ue(br, b); // bit_depth_chroma_minus8
      br.p += 1; // qpprime_y_zero_transform_bypass
      if ((b[br.p >> 3] >> (7 - (br.p & 7))) & 1) {
        br.p += 1;
        const lists = chroma === 3 ? 12 : 8;
        for (let i = 0; i < lists; i++) {
          if ((b[br.p >> 3] >> (7 - (br.p & 7))) & 1) {
            br.p += 1;
            scalingList(br, b, i < 6 ? 16 : 64);
          } else {
            br.p += 1;
          }
        }
      } else {
        br.p += 1;
      }
    }
    ue(br, b); // log2_max_frame_num_minus4
    const poct = ue(br, b);
    if (poct === 0) ue(br, b);
    else if (poct === 1) {
      br.p += 1;
      ue(br, b);
      ue(br, b);
      const n = ue(br, b);
      for (let i = 0; i < n; i++) ue(br, b);
    }
    ue(br, b); // max_num_ref_frames
    br.p += 1; // gaps_in_frame_num_value_allowed_flag
    const wMb = ue(br, b) + 1;
    const hMb = ue(br, b) + 1;
    const fmo = (b[br.p >> 3] >> (7 - (br.p & 7))) & 1;
    br.p += 1;
    if (!fmo) br.p += 1;
    br.p += 1; // direct_8x8_inference_flag
    let w = wMb * 16;
    let h = hMb * 16 * (2 - fmo);
    if ((b[br.p >> 3] >> (7 - (br.p & 7))) & 1) {
      br.p += 1;
      const cl = ue(br, b);
      const cr = ue(br, b);
      const ct = ue(br, b);
      const cb = ue(br, b);
      w -= 8 * (cl + cr);
      h -= 8 * (ct + cb);
    }
    if (w > 0 && h > 0 && w < 8192 && h < 8192) return { w, h };
  } catch (_) {}
  return null;
}

/* 在包的 payload 里找 NAL 头 00 00 01 <type>，返回 NAL 起点 */
function findNal(u8, from, to, type) {
  for (let i = from; i + 3 < to; i++) {
    if (u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 1 && u8[i + 3] === type) return i + 4;
  }
  return -1;
}

/* 只扫头部若干包，拿 SPS/PPS 签名与分辨率（用于判断是不是同一来源） */
function probeSegment(u8, limit = 512) {
  const n = Math.min(Math.floor(u8.length / TS_PKT), limit);
  let vpid = -1;
  let buf = null;
  let len = 0;
  for (let i = 0; i < n; i++) {
    const o = i * TS_PKT;
    if (u8[o] !== 0x47) continue;
    const pid = ((u8[o + 1] & 0x1f) << 8) | u8[o + 2];
    const afc = (u8[o + 3] >> 4) & 3;
    if (!(afc & 1)) continue;
    const from = o + 4 + (afc & 2 ? 1 + u8[o + 4] : 0);
    const to = o + TS_PKT;
    if (from >= to) continue;
    if (vpid < 0) {
      // 第一个视频 PID：负载起点是 PES 头且 stream_id 落在 0xE0–0xEF
      if (!(u8[o + 1] & 0x40)) continue;
      if (from + 4 > to || u8[from] !== 0 || u8[from + 1] !== 0 || u8[from + 2] !== 1) continue;
      const sid = u8[from + 3];
      if (sid < 0xe0 || sid > 0xef) continue;
      vpid = pid;
    }
    if (pid !== vpid) continue;
    // 顺序累积该 PID 的负载，SPS 可能落在跨包的码流里（不是每包都从 PES 头开始）
    if (!buf) buf = new Uint8Array(8192);
    const need = len + (to - from);
    if (need > buf.length) {
      const nb = new Uint8Array(Math.min(65536, Math.max(need, buf.length * 2)));
      nb.set(buf.subarray(0, len));
      buf = nb;
    }
    buf.set(u8.subarray(from, to), len);
    len += to - from;
    const a = findNal(buf, Math.max(0, len - (to - from) - 3), len, 0x67);
    if (a > 0) {
      let z = a;
      while (z + 4 < len && !(buf[z] === 0 && buf[z + 1] === 0 && buf[z + 2] === 1)) z++;
      const dims = spsDims(buf.subarray(a, Math.min(z + 4, a + 48)));
      const key = `${dims ? dims.w + 'x' + dims.h : '?'}|${Array.from(buf.subarray(a, a + 16)).join(',')}`;
      return { ok: true, vpid, key, dims };
    }
    if (len > 32768) { // 只留尾部，避免无限增长
      buf.copyWithin(0, len - 4096, len);
      len = 4096;
    }
  }
  return { ok: false };
}

/* 全量扫一遍取 PTS/DTS 区间（只读，不改字节） */
function tsRange(u8) {
  const r = { min: Infinity, max: -Infinity, video: 0 };
  const n = Math.floor(u8.length / TS_PKT);
  for (let i = 0; i < n; i++) {
    const h = pesHead(u8, i * TS_PKT);
    if (!h) continue;
    if (h.sid >= 0xe0) r.video++;
    const p = h.pay;
    if (u8[p + 7] & 0x80) bump(r, readTs33(u8, p + 9));
    if (u8[p + 7] & 0x40) bump(r, readTs33(u8, p + 14));
  }
  return r;
}

function bump(r, v) {
  if (v < r.min) r.min = v;
  if (v > r.max) r.max = v;
}

/* 只认「包首 + PES 起始 + 合法的 33 位时间戳标记」，否则会把负载里的随机字节
   当成时间戳（实测会读出 95263s 这种离谱值，把整条时间轴带偏） */
function pesHead(u8, o) {
  if (u8[o] !== 0x47) return null;
  if (!(u8[o + 1] & 0x40)) return null; // PUSI：PES 头只出现在负载起点
  const afc = (u8[o + 3] >> 4) & 3;
  if (!(afc & 1)) return null;
  const pay = o + 4 + (afc & 2 ? 1 + u8[o + 4] : 0);
  if (pay + 14 >= o + TS_PKT) return null;
  if (u8[pay] !== 0 || u8[pay + 1] !== 0 || u8[pay + 2] !== 1) return null;
  const sid = u8[pay + 3];
  if (!((sid >= 0xe0 && sid <= 0xef) || (sid >= 0xc0 && sid <= 0xdf))) return null;
  const fl = u8[pay + 7];
  if (!(fl & 0x80)) return null;
  const nib = u8[pay + 9] >> 4;
  if (nib !== 2 && nib !== 3) return null; // '0010' / '0011' + 标记位
  if (fl & 0x40) {
    const dnib = u8[pay + 14] >> 4;
    if (dnib !== 1 && dnib !== 3) return null;
  }
  return { pay, sid };
}

/* 原地平移一个分片的全部 PTS/DTS/PCR，并把 CC 接上一条片子的计数 */
function retimeSegment(u8, delta, ccMap) {
  const n = Math.floor(u8.length / TS_PKT);
  for (let i = 0; i < n; i++) {
    const o = i * TS_PKT;
    if (u8[o] !== 0x47) continue;
    const pid = ((u8[o + 1] & 0x1f) << 8) | u8[o + 2];
    const afc = (u8[o + 3] >> 4) & 3;
    const hasAf = (afc & 2) === 2;
    const hasPay = (afc & 1) === 1;
    // PCR（在 adaptation field 里，6 字节）
    if (hasAf && u8[o + 4] > 0 && u8[o + 5] & 0x10) {
      const p = o + 6;
      const base =
        u8[p] * 33554432 + u8[p + 1] * 131072 + u8[p + 2] * 512 + u8[p + 3] * 2 + (u8[p + 4] >> 7);
      const nb = (base % TS_MOD + delta + TS_MOD) % TS_MOD;
      u8[p] = Math.floor(nb / 33554432) & 0xff;
      u8[p + 1] = Math.floor(nb / 131072) & 0xff;
      u8[p + 2] = Math.floor(nb / 512) & 0xff;
      u8[p + 3] = Math.floor(nb / 2) & 0xff;
      u8[p + 4] = (u8[p + 4] & 0x7f) | ((nb & 1) << 7);
    }
    if (hasPay) {
      const h = pesHead(u8, o);
      if (h) {
        const p = h.pay;
        if (u8[p + 7] & 0x80) writeTs33(u8, p + 9, readTs33(u8, p + 9) + delta);
        if (u8[p + 7] & 0x40) writeTs33(u8, p + 14, readTs33(u8, p + 14) + delta);
      }
    }
    // continuity counter：有负载就递增，无负载重复上一个
    const prev = ccMap.get(pid);
    const cc = hasPay ? (prev === undefined ? 0 : (prev + 1) & 0x0f) : prev === undefined ? 0 : prev;
    u8[o + 3] = (u8[o + 3] & 0xf0) | cc;
    ccMap.set(pid, cc);
  }
  return n;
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

/* 按签名决定哪些分片是异源（贴片广告）：主源必须占 75% 以上，且异源不超过 25%，
   才敢跳过；否则一律保留，只做时间戳重写，避免误删正片。 */
function sigPlan(keys) {
  const counts = new Map();
  for (const k of keys) if (k) counts.set(k, (counts.get(k) || 0) + 1);
  if (!counts.size) return { skip: new Set(), dims: [] };
  let top = null;
  let topN = 0;
  for (const [k, n] of counts) if (n > topN) { top = k; topN = n; }
  const skip = new Set();
  const dims = new Set();
  keys.forEach((k, i) => {
    if (k && k !== top) {
      skip.add(i);
      const head = (k.split('|')[0] || '').split('x')[0];
      dims.add(head && head !== '?' ? `${head} 宽` : '分辨率不同');
    }
  });
  const total = keys.length;
  const known = keys.filter(Boolean).length;
  // 认不出来的分片太多时不敢动手，宁可只重写时间戳
  if (total === 0 || known / total < 0.6) return { skip: new Set(), dims: [] };
  if (topN < known * 0.75 || skip.size / known > 0.25) return { skip: new Set(), dims: [] };
  return { skip, dims: [...dims].filter(Boolean) };
}

/* 顺序读各片、重写时间戳后写进同一个 writable：边写边删，内存只驻留一片 */
async function mergeParts(dir, count, ext, onTick) {
  const cc = new Map();
  const keys = [];
  if (ext === 'ts') {
    for (let i = 0; i < count; i++) {
      try {
        const f = await (await dir.getFileHandle(partName(i))).getFile();
        const head = new Uint8Array(await f.slice(0, 196608).arrayBuffer());
        keys.push(probeSegment(head).key || null);
      } catch (_) {
        keys.push(null);
      }
    }
  }
  const plan = ext === 'ts' ? sigPlan(keys) : { skip: new Set(), dims: [] };

  const out = await dir.getFileHandle('merged.' + ext, { create: true });
  const w = await out.createWritable();
  let size = 0;
  let cursor = 90000; // 从 1s 起步，避免第一片原本 1.48s 起算被平移到负值
  let skipped = 0;
  try {
    for (let i = 0; i < count; i++) {
      const name = partName(i);
      const file = await (await dir.getFileHandle(name)).getFile();
      if (plan.skip.has(i)) {
        skipped += file.size;
        try { await dir.removeEntry(name); } catch (_) {}
        continue;
      }
      let buf = new Uint8Array(await file.arrayBuffer());
      if (ext === 'ts') {
        const r = tsRange(buf);
        const span = r.max - r.min;
        if (r.video > 0 && Number.isFinite(r.min) && span >= 0 && span < 90000 * 600) {
          retimeSegment(buf, cursor - r.min, cc);
          cursor += span + TS_GAP;
        } else {
          cursor += TS_GAP;
        }
      }
      size += buf.byteLength;
      await w.write(buf);
      buf = null;
      try { await dir.removeEntry(name); } catch (_) {}
      if (onTick) onTick(i + 1, count);
    }
  } finally {
    await w.close();
  }
  const file = await out.getFile();
  return { file, size, skipped, dims: plan.dims };
}

/* 没有 OPFS 时的回落：分片都在内存里，同样先签名再重写时间戳 */
function mergePartsMemory(parts, ext, onTick) {
  const cc = new Map();
  const keys = parts.map((p) => {
    try { return probeSegment(p instanceof Uint8Array ? p.subarray(0, 196608) : new Uint8Array(p).subarray(0, 196608)).key || null; }
    catch (_) { return null; }
  });
  const plan = ext === 'ts' ? sigPlan(keys) : { skip: new Set(), dims: [] };
  let cursor = 90000;
  let skipped = 0;
  const out = [];
  parts.forEach((p, i) => {
    let buf = p instanceof Uint8Array ? p : new Uint8Array(p);
    if (plan.skip.has(i)) { skipped += buf.byteLength; return; }
    if (ext === 'ts') {
      const r = tsRange(buf);
      const span = r.max - r.min;
      if (r.video > 0 && Number.isFinite(r.min) && span >= 0 && span < 90000 * 600) {
        retimeSegment(buf, cursor - r.min, cc);
        cursor += span + TS_GAP;
      } else {
        cursor += TS_GAP;
      }
    }
    out.push(buf);
    if (onTick) onTick(i + 1, parts.length);
  });
  return { parts: out, skipped, dims: plan.dims };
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
  let note = '';
  if (dir) {
    const out = await mergeParts(dir, count, container, (n, total) => {
      t.text = `重写时间戳并拼接 ${n}/${total}…`;
      postTask(t);
    });
    /* OPFS 取回的 File 没有 MIME，而 blob: 下载的扩展名由 MIME 决定：空 MIME 一律被改成 .txt。
       这里用同一份数据再包一层带类型的 Blob（Blob 构造只引用底层数据，不会把内容读进内存），
       扩展名再由 background 的 downloads.onDeterminingFilename 建议回 .ts/.mp4。 */
    file = new Blob([out.file], { type });
    if (out.dims.length) note = ` · 已跳过异源分片 ${out.dims.join('/')}（约 ${fmtMB(out.skipped)}，疑似贴片广告）`;
    t.text = `拼接完成 · ${fmtMB(out.size)}${note}，正在保存…`;
  } else {
    const out = mergePartsMemory([...(head ? [head] : []), ...memoryParts], container, (n, total) => {
      t.text = `重写时间戳并拼接 ${n}/${total}…`;
      postTask(t);
    });
    file = new Blob(out.parts, { type });
    if (out.dims.length) note = ` · 已跳过异源分片 ${out.dims.join('/')}（疑似贴片广告）`;
    t.text = `拼接完成${note}，正在保存…`;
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
