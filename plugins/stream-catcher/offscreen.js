/* 视频流抓取器 · offscreen 文档
 * 两种能力：
 *  1) 录制：tabCapture 流 -> MediaRecorder，浏览器在解码层把任意分片流拼好，停止时生成单个文件。
 *  2) 合并：直接下载 HLS 播放列表里的分片字节（含 AES-128 解密），按顺序拼接成一个文件。
 * 说明：Chrome 的 service worker 里没有 URL.createObjectURL，所以所有 Blob 都在这里生成 URL。
 */

let recorder = null;
let starting = false;
const recordingUrls = new Set();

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
        enqueueTasks(Array.isArray(msg.tasks) ? msg.tasks : []);
        sendResponse({ ok: true });
      } else if (msg.type === 'merge') {
        // 单条入队（页面检测列表里的「下载并合并」仍走这里）
        enqueueTasks([{ id: msg.id || 'mk-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7), url: msg.url, title: msg.title, concurrency: msg.concurrency }]);
        sendResponse({ ok: true });
      } else if (msg.type === 'mergeCancel') {
        const ok = cancelTask(msg.id);
        sendResponse(ok ? { ok } : { ok, error: '任务已结束或已进入保存阶段' });
      } else if (msg.type === 'cleanupRecording') {
        if (recordingUrls.delete(msg.url)) URL.revokeObjectURL(msg.url);
        sendResponse({ ok: true });
      } else if (msg.type === 'cleanupMerge') {
        await cleanupMerge(msg.id);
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
  if (starting || recorder) throw new Error('已在录制中');
  starting = true;
  let stream;
  let audioCtx;
  const chunks = [];
  let bytes = 0;
  let lastReport = 0;
  const cleanup = () => {
    if (recorder) {
      recorder.ondataavailable = recorder.onerror = recorder.onstop = null;
      recorder = null;
    }
    for (const track of stream?.getTracks() || []) track.stop();
    if (audioCtx) audioCtx.close().catch(() => {});
    chunks.length = 0;
  };

  try {
    const base = { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: base, video: base });
    } catch (_) {
      // 个别标签页没有音频轨道，退化成纯视频录制
      stream = await navigator.mediaDevices.getUserMedia({ video: base });
    }

    // tabCapture 会让标签页静音，录制时把声音接回输出。
    if (stream.getAudioTracks?.().length) {
      try {
        audioCtx = new AudioContext();
        audioCtx.createMediaStreamSource(stream).connect(audioCtx.destination);
        if (audioCtx.state === 'suspended') await audioCtx.resume();
      } catch (_) {}
    }

    const height = stream.getVideoTracks()[0]?.getSettings?.().height;
    const picked = pickMime(mimeType);
    const opts = { videoBitsPerSecond: Number(bitrate) || 8000000, audioBitsPerSecond: 128000 };
    if (picked) opts.mimeType = picked;
    recorder = new MediaRecorder(stream, opts);
    recorder.ondataavailable = (e) => {
      if (!e.data?.size) return;
      chunks.push(e.data);
      bytes += e.data.size;
      const now = Date.now();
      if (now - lastReport > 500) {
        lastReport = now;
        post({ type: 'progress', bytes });
      }
    };
    recorder.onerror = (e) => {
      post({ type: 'error', error: '录制出错：' + (e.error?.name || 'UnknownError') });
      cleanup();
    };
    recorder.onstop = () => {
      try {
        if (!bytes) throw new Error('未录到有效内容，请播放视频后再试');
        const type = recorder.mimeType || 'video/webm';
        const blob = new Blob(chunks, { type });
        const filename = buildFilename({ title, ext: extOf(type), hint: height ? height + 'p' : '' });
        const url = URL.createObjectURL(blob);
        recordingUrls.add(url);
        post({ type: 'finished', url, size: blob.size, filename });
      } catch (e) {
        post({ type: 'error', error: e.message });
      } finally {
        cleanup();
      }
    };
    recorder.start(1000);
  } catch (e) {
    cleanup();
    throw e;
  } finally {
    starting = false;
  }
}

function stopCapture() {
  // stop() 先切换到 inactive，最后一块数据在稍后的 stop 事件前送达。
  if (!recorder) throw new Error('当前录制已结束');
  if (recorder.state !== 'inactive') recorder.stop();
}

/* ---------------- HLS 分片合并 ---------------- */

function absUrl(u, base) {
  let url;
  try { url = new URL(u, base); } catch (_) { throw new Error('播放列表中的地址无效'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('播放列表仅支持 HTTP 或 HTTPS 地址');
  return url.href;
}

// 按完整属性名匹配，跳过双引号内的逗号和等号（例如签名 URL、CODECS）。
function attributes(line) {
  const attrs = Object.create(null);
  const values = line.slice(line.indexOf(':') + 1);
  for (const [, name, value] of values.matchAll(/(?:^|,)\s*([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
    attrs[name] = value.replace(/^"|"$/g, '').trim();
  }
  return attrs;
}

function abortError() {
  const e = new Error('已取消');
  e.name = 'AbortError';
  return e;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError();
}

function retryDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(abortError());
    }
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

// 超时覆盖响应体读取，并独立于用户取消。地址可能含签名，错误只展示主机。
async function fetchResource(url, signal, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    throwIfAborted(signal);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, 60000);
    let retry = true;
    try {
      const r = await fetch(url, { credentials: 'include', signal: controller.signal });
      if (!r.ok || r.status === 206) {
        retry = r.status >= 500 || r.status === 408 || r.status === 429;
        r.body?.cancel().catch(() => {});
        throw new Error('HTTP ' + r.status);
      }
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (!bytes.length) throw new Error('响应为空');
      // 过期签名可能被重定向到返回 200 的登录页，避免把 HTML 混进视频。
      if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(new TextDecoder().decode(bytes.subarray(0, 64)))) {
        retry = false;
        throw new Error('服务器返回了网页，请检查地址是否过期');
      }
      return { bytes, url: r.url || url };
    } catch (e) {
      throwIfAborted(signal);
      last = controller.signal.aborted ? '请求超时' : e.name === 'TypeError' ? '网络请求失败' : e.message;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
    if (!retry || i + 1 >= tries) break;
    await retryDelay(400 * (i + 1), signal);
  }
  throw new Error(`${new URL(url).host} 拉取失败：${last}`);
}

async function fetchBytes(url, signal, tries) {
  return (await fetchResource(url, signal, tries)).bytes;
}

async function fetchPlaylist(url, signal) {
  const resource = await fetchResource(url, signal);
  const text = new TextDecoder('utf-8').decode(resource.bytes).trim();
  if (text.split('\n', 1)[0].trim() !== '#EXTM3U') throw new Error('未获取到有效的 HLS 播放列表');
  return { text, url: resource.url };
}

function hexToBytes(hex) {
  if (!/^[\da-f]{1,32}$/i.test(hex)) throw new Error('EXT-X-KEY 的 IV 无效');
  const out = new Uint8Array(16);
  hex = hex.padStart(32, '0');
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function seqIv(seq) {
  const iv = new Uint8Array(16);
  new DataView(iv.buffer).setBigUint64(8, BigInt(seq));
  return iv;
}

// 每个任务有独立的 AbortSignal。相同 URI 即使逐片切换 IV，也只拉取和导入一次。
const keyCache = new WeakMap();

async function importKey(uri, signal) {
  const bytes = await fetchBytes(uri, signal);
  if (bytes.length !== 16) throw new Error('AES-128 密钥长度应为 16 字节');
  return crypto.subtle.importKey('raw', bytes, { name: 'AES-CBC' }, false, ['decrypt']);
}

async function decryptSegment(data, seg, signal) {
  if (seg.key.method !== 'AES-128') throw new Error('不支持的 HLS 加密方式：' + seg.key.method);
  if (!seg.key.uri) throw new Error('EXT-X-KEY 缺少 URI');
  const owner = signal || seg.key;
  if (!keyCache.has(owner)) keyCache.set(owner, new Map());
  const keys = keyCache.get(owner);
  if (!keys.has(seg.key.uri)) keys.set(seg.key.uri, importKey(seg.key.uri, signal));
  const ck = await keys.get(seg.key.uri);
  const iv = seg.key.iv ? hexToBytes(seg.key.iv.replace(/^0x/i, '')) : seqIv(seg.seq);
  const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, ck, data);
  return new Uint8Array(plain);
}

function parseMaster(text, base) {
  const variants = [];
  let attrs = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      attrs = attributes(line);
    } else if (attrs && line && !line.startsWith('#')) {
      const res = /^(\d+)x(\d+)$/.exec(attrs.RESOLUTION);
      variants.push({
        bw: Number(attrs.BANDWIDTH) || 0,
        resH: res ? Number(res[2]) : 0,
        url: absUrl(line, base)
      });
      attrs = null;
    }
  }
  return variants.sort((a, b) => b.bw - a.bw);
}

async function resolvePlaylist(url, signal) {
  let hint = '';
  let { text, url: mediaUrl } = await fetchPlaylist(url, signal);

  const masterTag = /^#EXT-X-STREAM-INF:/m;
  if (masterTag.test(text)) {
    const variants = parseMaster(text, mediaUrl);
    if (!variants.length) throw new Error('master playlist 里没解析出清晰度分支');
    if (variants[0].resH) hint = `${variants[0].resH}p`;
    ({ text, url: mediaUrl } = await fetchPlaylist(variants[0].url, signal));
    if (masterTag.test(text)) throw new Error('不支持嵌套的 master playlist');
  }

  const lines = text.split(/\r?\n/);
  // HLS 序号为 64 位无符号数，提前转 Number 会使隐式 IV 丢失低位。
  const firstSeq = /^#EXT-X-MEDIA-SEQUENCE:(.*)$/m.exec(text)?.[1].trim() ?? '0';
  if (!/^\d{1,20}$/.test(firstSeq)) throw new Error('EXT-X-MEDIA-SEQUENCE 序号无效');
  let seq = BigInt(firstSeq);

  let mapUri = null;
  let mapKey = null;
  let currentKey = null;
  let pendingDur = null;
  let pendingDisc = false;
  let ended = false;
  const segments = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line === '#EXT-X-ENDLIST') {
      ended = true;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      throw new Error('该播放列表使用 EXT-X-BYTERANGE（单文件切片），请改用「录制」模式');
    } else if (line.startsWith('#EXTINF:')) {
      if (pendingDur !== null) throw new Error('EXTINF 后缺少分片地址');
      const d = parseFloat(line.slice(8));
      pendingDur = Number.isFinite(d) && d > 0 ? d : 0;
    } else if (line === '#EXT-X-DISCONTINUITY') {
      pendingDisc = true;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = attributes(line);
      if (!attrs.URI) throw new Error('EXT-X-MAP 缺少 URI');
      if ('BYTERANGE' in attrs) throw new Error('初始化段使用 BYTERANGE，请改用「录制」模式');
      if (currentKey && !currentKey.iv) throw new Error('加密初始化段需要显式 IV');
      const uri = absUrl(attrs.URI, mediaUrl);
      if (segments.length && (mapUri !== uri || mapKey?.uri !== currentKey?.uri || mapKey?.iv !== currentKey?.iv)) {
        throw new Error('暂不支持中途变更初始化段，请改用「录制」模式');
      }
      mapUri = uri;
      mapKey = currentKey;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = attributes(line);
      const method = attrs.METHOD?.toUpperCase();
      if (!method) throw new Error('EXT-X-KEY 缺少 METHOD');
      if (method === 'NONE') {
        currentKey = null;
      } else {
        if (method !== 'AES-128') throw new Error('不支持的 HLS 加密方式：' + method);
        if (attrs.KEYFORMAT && attrs.KEYFORMAT !== 'identity') throw new Error('不支持该 HLS 密钥格式');
        if (!attrs.URI) throw new Error('EXT-X-KEY 缺少 URI');
        if ('IV' in attrs) hexToBytes(attrs.IV.replace(/^0x/i, ''));
        currentKey = { method, uri: absUrl(attrs.URI, mediaUrl), iv: attrs.IV || null };
      }
    } else if (!line.startsWith('#')) {
      if (pendingDur === null) throw new Error('分片地址前缺少 EXTINF');
      if (seq > 0xffffffffffffffffn) throw new Error('分片序号超出支持范围');
      segments.push({
        url: absUrl(line, mediaUrl),
        seq: seq <= Number.MAX_SAFE_INTEGER ? Number(seq) : seq,
        key: currentKey,
        dur: pendingDur,
        disc: pendingDisc
      });
      seq++;
      pendingDur = null;
      pendingDisc = false;
    }
  }

  if (pendingDur !== null) throw new Error('EXTINF 后缺少分片地址');
  if (!ended) throw new Error('播放列表缺少 EXT-X-ENDLIST，直播或尚未结束的视频请使用「录制」模式');
  if (!segments.length) throw new Error('没有可下载的分片（直播流请改用「录制」模式）');
  return { segments, mapUri, mapKey, container: mapUri ? 'mp4' : 'ts', hint };
}

async function pool(items, worker, limit, controller) {
  let cursor = 0;
  let failure;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    try {
      while (cursor < items.length) {
        const idx = cursor++;
        await worker(items[idx], idx);
      }
    } catch (error) {
      // 失败后停止派发，等所有在途写入结束再让队列清理目录。
      if (!failure) {
        failure = error;
        cursor = items.length;
        controller?.abort();
      }
    }
  });
  await Promise.all(runners);
  if (failure) throw failure;
}

/* ---------------- TS 时间戳重写（合并分片） ---------------- */
/* 为什么需要这一步：站点下发的 HLS 分片常常各自从 0 开始计时（同一集由不同任务/不同
   CDN 切片编码，每片重新起算），直接按字节拼接后容器时间轴会塌缩成单片段的长度。
   实测一例：47:32 的成片被 ffprobe 报成 16.48s，码率 197Mbps，还夹着 3 处 DTS 回退，
   播放器进度条乱跳。这里对连续的时间戳保持相对间隔，遇到重置时把 PTS/DTS/PCR
   一起平移到累计时间轴上，并接续 continuity counter。用 SPS 的分辨率识别疑似异源分片。 */

const TS_PKT = 188;
const TS_MOD = 8589934592; // 2^33：PTS/DTS/PCR 的 base 都是 33 位
const TS_HZ = 90000;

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
function readBit(br, b) {
  if (br.p >= b.length * 8) throw new RangeError('SPS 数据不足');
  const p = br.p++;
  return (b[p >> 3] >> (7 - (p & 7))) & 1;
}

function ue(br, b) {
  let z = 0;
  while (!readBit(br, b)) {
    if (++z > 31) throw new RangeError('SPS 编码异常');
  }
  let v = 0;
  for (let i = 0; i < z; i++) v = v * 2 + readBit(br, b);
  return 2 ** z - 1 + v;
}

const HIGH_PROFILES = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];

/* 有符号 exp-Golomb，只给 scaling list 用 */
function se(br, b) {
  const v = ue(br, b);
  return v & 1 ? (v + 1) / 2 : -v / 2;
}

function scalingList(br, b, size) {
  let lastScale = 8;
  let nextScale = 8;
  for (let j = 0; j < size; j++) {
    if (nextScale !== 0) nextScale = (lastScale + se(br, b) + 256) % 256;
    if (nextScale !== 0) lastScale = nextScale;
  }
}

/* 从裸 SPS（已去掉起始码和 NAL 头）解出宽高；解析失败返回 null，不影响合并 */
function spsDims(raw) {
  try {
    // 去掉防竞争字节 00 00 03 -> 00 00
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === 0 && raw[i + 1] === 0 && raw[i + 2] === 3) { out.push(0, 0); i += 2; }
      else out.push(raw[i]);
    }
    const b = out;
    const br = { p: 24 }; // profile_idc / constraint flags / level_idc
    const prof = b[0];
    ue(br, b); // seq_parameter_set_id
    let chroma = 1;
    if (HIGH_PROFILES.includes(prof)) {
      chroma = ue(br, b);
      if (chroma > 3) return null;
      const separate = chroma === 3 && readBit(br, b);
      ue(br, b); // bit_depth_luma_minus8
      ue(br, b); // bit_depth_chroma_minus8
      br.p += 1; // qpprime_y_zero_transform_bypass
      if (readBit(br, b)) {
        const lists = chroma === 3 ? 12 : 8;
        for (let i = 0; i < lists; i++) {
          if (readBit(br, b)) scalingList(br, b, i < 6 ? 16 : 64);
        }
      }
      if (separate) chroma = 0;
    } else if (![66, 77, 88].includes(prof)) return null;
    ue(br, b); // log2_max_frame_num_minus4
    const poct = ue(br, b);
    if (poct > 2) return null;
    if (poct === 0) ue(br, b);
    else if (poct === 1) {
      br.p += 1;
      ue(br, b);
      ue(br, b);
      const n = ue(br, b);
      if (n > 255) return null;
      for (let i = 0; i < n; i++) ue(br, b);
    }
    ue(br, b); // max_num_ref_frames
    br.p += 1; // gaps_in_frame_num_value_allowed_flag
    const wMb = ue(br, b) + 1;
    const hMb = ue(br, b) + 1;
    const fmo = readBit(br, b);
    if (!fmo) br.p += 1;
    br.p += 1; // direct_8x8_inference_flag
    let w = wMb * 16;
    let h = hMb * 16 * (2 - fmo);
    if (readBit(br, b)) {
      const cl = ue(br, b);
      const cr = ue(br, b);
      const ct = ue(br, b);
      const cb = ue(br, b);
      w -= (chroma === 1 || chroma === 2 ? 2 : 1) * (cl + cr);
      h -= (chroma === 1 ? 2 : 1) * (2 - fmo) * (ct + cb);
    }
    if (w > 0 && h > 0 && w < 8192 && h < 8192) return { w, h };
  } catch (_) {}
  return null;
}

/* 在包的 payload 里找起始码，type 为空时接受任意后续 NAL。 */
function findNal(u8, from, to, type) {
  for (let i = from; i + 3 < to; i++) {
    if (u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 1 && (type == null || u8[i + 3] === type)) return i;
  }
  return -1;
}

/* 只扫头部若干包。SPS 或起始码可能跨包，直到下一个起始码出现才尝试判定分辨率。 */
function probeSegment(u8, limit = 512) {
  const n = Math.min(Math.floor(u8.length / TS_PKT), limit);
  let vpid = -1;
  let buf = null;
  let len = 0;
  let start = -1;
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
    if (!buf) buf = new Uint8Array(1024);
    if (len + to - from > buf.length) break;
    buf.set(u8.subarray(from, to), len);
    len += to - from;
    if (start < 0) {
      const code = findNal(buf, 0, len, 0x67);
      if (code < 0) {
        // 只保留可能构成下一个起始码的最后 3 字节。
        buf.copyWithin(0, Math.max(0, len - 3), len);
        len = Math.min(3, len);
        continue;
      }
      start = code + 4;
    }
    const end = findNal(buf, start, len);
    if (end < 0) continue;
    const dims = spsDims(buf.subarray(start, end));
    if (!dims) break;
    return { ok: true, vpid, key: `${dims.w}x${dims.h}`, dims };
  }
  return { ok: false };
}

/* 时间戳在 2^33 处回绕，取离参考值最近的一圈。 */
function tsDiff(value, reference) {
  const diff = value - reference;
  return diff - Math.round(diff / TS_MOD) * TS_MOD;
}

/* 按视频解码时间取区间，避免 B 帧的显示顺序或跨边界的音频拉长每个分片。 */
function tsRange(u8) {
  let anchor;
  let min = Infinity;
  let max = -Infinity;
  let video = 0;
  const n = Math.floor(u8.length / TS_PKT);
  for (let i = 0; i < n; i++) {
    const h = pesHead(u8, i * TS_PKT);
    if (!h || h.sid < 0xe0) continue;
    const ts = readTs33(u8, h.pay + (h.hasDts ? 14 : 9));
    if (video === 0) anchor = ts;
    video++;
    const time = anchor + tsDiff(ts, anchor);
    min = Math.min(min, time);
    max = Math.max(max, time);
  }
  return { min, max, video };
}

function validTs33(u8, p, prefix) {
  return (u8[p] >> 4) === prefix && (u8[p] & u8[p + 2] & u8[p + 4] & 1) === 1;
}

/* 只认「包首 + PES 起始 + 合法的 33 位时间戳标记」，否则会把负载里的随机字节
   当成时间戳（实测会读出 95263s 这种离谱值，把整条时间轴带偏） */
function pesHead(u8, o) {
  if (u8[o] !== 0x47) return null;
  if ((u8[o + 1] & 0xc0) !== 0x40 || (u8[o + 3] & 0xc0)) return null; // PUSI 且无错误或加扰
  const afc = (u8[o + 3] >> 4) & 3;
  if (!(afc & 1)) return null;
  const pay = o + 4 + (afc & 2 ? 1 + u8[o + 4] : 0);
  if (pay + 14 > o + TS_PKT) return null;
  if (u8[pay] !== 0 || u8[pay + 1] !== 0 || u8[pay + 2] !== 1) return null;
  const sid = u8[pay + 3];
  if (!((sid >= 0xe0 && sid <= 0xef) || (sid >= 0xc0 && sid <= 0xdf))) return null;
  const fl = u8[pay + 7];
  if ((u8[pay + 6] & 0xc0) !== 0x80 || !(fl & 0x80)) return null;
  const hasDts = !!(fl & 0x40);
  if (u8[pay + 8] < (hasDts ? 10 : 5)) return null;
  if (!validTs33(u8, pay + 9, hasDts ? 3 : 2)) return null;
  // 跨包时间戳无法在当前包内安全改写。不能把下一包的包头当作 DTS 的尾部。
  if (hasDts && (pay + 19 > o + TS_PKT || !validTs33(u8, pay + 14, 1))) return null;
  return { pay, sid, hasDts };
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
    if (hasAf && u8[o + 4] >= 7 && u8[o + 4] <= 183 && (u8[o + 5] & 0x10)) {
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
        writeTs33(u8, p + 9, readTs33(u8, p + 9) + delta);
        if (h.hasDts) writeTs33(u8, p + 14, readTs33(u8, p + 14) + delta);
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

async function writePart(dir, index, data) {
  const fh = await dir.getFileHandle(partName(index), { create: true });
  const w = await fh.createWritable();
  try {
    await w.write(data);
  } finally {
    await w.close();
  }
}

/* 只以完整 SPS 解析出的分辨率计数。主分辨率须覆盖全部分片的至少 75%，
   同分辨率但编码参数有变化、或分辨率未知的分片都保留。 */
function sigPlan(keys = []) {
  const counts = new Map();
  for (const key of keys) if (key) counts.set(key, (counts.get(key) || 0) + 1);
  const skip = new Set();
  const dims = new Set();
  for (const [primary, count] of counts) {
    if (count < keys.length * 0.75) continue;
    keys.forEach((key, i) => {
      if (key && key !== primary) {
        skip.add(i);
        dims.add(key);
      }
    });
    break;
  }
  return { skip, dims: [...dims] };
}

/* 两种存储路径共用同一条时间轴。正常连续播放保留原始帧间距；
   重置、显式断点、跳过分片后按 EXTINF 接续，缺失时从解码时间估算一帧。 */
function createTsRewriter(segments = []) {
  const cc = new Map();
  let previous = null;
  let next = TS_HZ; // 从 1s 起步，给更早的 PCR 和音频留余量
  return (buf, i) => {
    const segment = segments[i];
    const ticks = Math.round(segment?.dur * TS_HZ);
    const duration = Number.isSafeInteger(ticks) && ticks > 0 ? ticks : 0;
    const { min, max, video } = tsRange(buf);
    const span = max - min;
    if (!video || span >= TS_HZ * 600) {
      previous = null;
      next += duration;
      return;
    }

    let start = next;
    if (previous && i === previous.index + 1 && !segment?.disc) {
      const gap = tsDiff(min, previous.end);
      if (gap > 0 && gap <= TS_HZ) start = previous.outputEnd + gap;
    }
    retimeSegment(buf, start - min, cc);
    const frame = video > 1 ? Math.max(1, Math.round(span / (video - 1))) : 3600;
    next = start + (duration > span ? duration : span + frame);
    previous = { index: i, end: max, outputEnd: start + span };
  };
}

/* 签名在下载落盘前取得，合并只顺序读取一次。MP4 可直接交给 writable。 */
async function mergeParts(dir, count, ext, onTick, { segments, keys, signal } = {}) {
  throwIfAborted(signal);
  const rewrite = ext === 'ts' ? createTsRewriter(segments) : null;
  const { skip, dims } = sigPlan(rewrite ? keys : []);
  const out = await dir.getFileHandle('merged.' + ext, { create: true });
  const w = await out.createWritable();
  let size = 0;
  let skipped = 0;
  try {
    for (let i = 0; i < count; i++) {
      throwIfAborted(signal);
      const name = partName(i);
      const file = await (await dir.getFileHandle(name)).getFile();
      if (skip.has(i)) {
        skipped += file.size;
      } else {
        const data = rewrite ? new Uint8Array(await file.arrayBuffer()) : file;
        throwIfAborted(signal);
        if (rewrite) rewrite(data, i);
        await w.write(data);
        size += file.size;
      }
      try { await dir.removeEntry(name); } catch (_) {}
      if (onTick) onTick(i + 1, count);
    }
    throwIfAborted(signal);
    await w.close();
  } catch (err) {
    try { await w.abort(); } catch (_) {}
    throw err;
  }
  const file = await out.getFile();
  throwIfAborted(signal);
  return { file, size, skipped, dims };
}

/* 没有 OPFS 时分片都在内存里。给事件循环留出处理取消消息的机会。 */
async function mergePartsMemory(parts, ext, onTick, { segments, keys, signal } = {}) {
  throwIfAborted(signal);
  const rewrite = ext === 'ts' ? createTsRewriter(segments) : null;
  const { skip, dims } = sigPlan(rewrite ? keys : []);
  let skipped = 0;
  const out = [];
  let lastYield = Date.now();
  for (let i = 0; i < parts.length; i++) {
    if (Date.now() - lastYield >= 50) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      lastYield = Date.now();
    }
    throwIfAborted(signal);
    const part = parts[i];
    if (skip.has(i)) {
      skipped += part.byteLength;
    } else {
      const buf = part instanceof Uint8Array ? part : new Uint8Array(part);
      if (rewrite) rewrite(buf, i);
      out.push(buf);
    }
    if (onTick) onTick(i + 1, parts.length);
  }
  throwIfAborted(signal);
  return { parts: out, skipped, dims };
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
  const { segments, mapUri, mapKey, container, hint } = await resolvePlaylist(t.url, t.signal);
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
    if (mapKey) head = await decryptSegment(head, { key: mapKey }, t.signal);
    gotBytes += head.byteLength;
    if (dir) await writePart(dir, 0, head);
    done++;
    tick(true);
  }

  const memoryParts = dir ? null : new Array(segments.length);
  const offset = mapUri ? 1 : 0;

  const keys = container === 'ts' && t.skipOtherResolutions ? new Array(segments.length) : undefined;
  await pool(
    segments,
    async (segment, i) => {
      throwIfAborted(t.signal);
      let data = await fetchBytes(segment.url, t.signal);
      if (segment.key) data = await decryptSegment(data, segment, t.signal);
      throwIfAborted(t.signal);
      if (keys) keys[i] = probeSegment(data).key || null;
      gotBytes += data.byteLength;
      if (dir) await writePart(dir, i + offset, data);
      else memoryParts[i] = data;
      done++;
      tick(false);
    },
    conc, t.abort
  );
  throwIfAborted(t.signal);
  tick(true);

  const options = { segments, keys, signal: t.signal };
  const onTick = (n, total) => {
    const now = Date.now();
    if (n > 1 && n < total && now - lastTick < 250) return;
    lastTick = now;
    t.text = `正在拼接 ${n}/${total}…`;
    postTask(t);
  };
  if (head && !dir) memoryParts.unshift(head);
  const out = dir ? await mergeParts(dir, count, container, onTick, options)
    : await mergePartsMemory(memoryParts, container, onTick, options);
  throwIfAborted(t.signal);

  // OPFS File 没有 MIME，补全类型避免 Chrome 将扩展名写成 .txt。
  const type = container === 'mp4' ? 'video/mp4' : 'video/mp2t';
  const file = new Blob(dir ? [out.file] : out.parts, { type });
  const filename = uniqueName(buildFilename({ title: t.title, ext: container, hint: t.hint }));
  const note = out.dims.length ? ` · 已跳过异源分片 ${out.dims.join('/')}（约 ${fmtMB(out.skipped)}）` : '';
  t.text = `拼接完成 · ${fmtMB(file.size)}${note}，正在保存…`;
  t.pct = 100;
  const url = URL.createObjectURL(file);
  taskBlobUrls.set(t.id, url);
  t.status = 'saving';
  t.filename = filename;
  postTask(t);
  post({ type: 'mergeFinished', id: t.id, url, size: file.size, filename, note });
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
      title: raw.title || titleFromUrl(raw.url),
      concurrency: raw.concurrency,
      skipOtherResolutions: raw.skipOtherResolutions === true,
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
    return true;
  }
  if (currentTask && currentTask.id === id) {
    currentTask.canceled = true;
    currentTask.text = '正在取消…';
    postTask(currentTask);
    try { if (currentTask.abort) currentTask.abort.abort(); } catch (_) {}
    return true;
  }
  return false;
}
