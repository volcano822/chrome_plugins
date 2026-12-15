/* 视频流抓取器 · 文件名生成
 * 目标：默认文件名一眼能看出是哪部片、哪一集、什么清晰度，且不带站点尾巴和促销词。
 * 例：罪恶拼图 第08集 1080p 20261207-1325.ts
 */

const NOISE_PATTERNS = [
  /完整版?/g,
  /免费在线观看/g,
  /免费观看/g,
  /在线观看/g,
  /在线播放/g,
  /高清完整版/g,
  /未删减/g,
  /无删减/g,
  /高清版/g,
  /中文字幕/g,
  /国语版?/g,
  /—\s*[^—]{1,12}$/,
  /\s+/g
];

const GENERIC_NAME = /^(index|playlist|master|manifest|media|videos?|movies?|files?|downloads?|video|main|out|output|stream|hls|chunklist|download|movie|file|test|assets?|static|public|\d+|[a-f0-9]{16,})$/i;
const WEAK_SEGMENT = /^(\d+k|\d{3,4}p|\d{8}|\d{4}-\d{2}-\d{2}|hd|sd|vod|hls)$/i;

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch (_) {
    return s;
  }
}

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
}

/** 把页面标题清洗成可做文件名的片段，最多 60 字；清不出来返回空串 */
function cleanTitle(raw) {
  let s = decodeEntities(raw || '');
  s = s.replace(/[\u0000-\u001f\u007f]/g, ' ');
  s = s.replace(/[|｜]/g, ' - ');
  s = s.replace(/[_—·•]+/g, ' - ');
  s = s.replace(/[\\/:*?"<>\r\n\t]/g, ' ');

  for (const re of NOISE_PATTERNS) s = s.replace(re, ' ');
  s = s.replace(/\s*-\s*/g, ' - ').replace(/(\s*-\s*)+/g, ' - ').trim();

  // 去掉尾部站点名：只丢“短、无数字、不是集数”的末段，且至少保留一段
  for (let i = 0; i < 2; i++) {
    const parts = s.split(' - ').map((x) => x.trim()).filter(Boolean);
    if (parts.length < 2) break;
    const tail = parts[parts.length - 1];
    const useful = tail.length >= 2 && tail.length <= 12 && !/\d/.test(tail) && !/^(第.+集|ep\s*\d+|s\d+e\d+)/i.test(tail);
    if (!useful) break;
    parts.pop();
    s = parts.join(' - ');
  }

  s = s.replace(/^[\s\-_.]+|[\s\-_.]+$/g, '').replace(/\s+/g, ' ');
  const chars = [...s];
  if (chars.length > 60) s = chars.slice(0, 60).join('').trim();
  return s;
}

function cleanSegment(raw) {
  let s = decodeEntities(raw || '');
  s = s.replace(/[\u0000-\u001f\u007f]/g, ' ');
  s = s.replace(/[\\/:*?"<>|]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/^[\s\-_.]+|[\s\-_.]+$/g, '');
  const chars = [...s];
  return chars.length > 40 ? chars.slice(0, 40).join('').trim() : s;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 20261207-1325 */
function stampName(at) {
  const d = at instanceof Date ? at : new Date(at || Date.now());
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch (_) {
    return '';
  }
}

/** 从流地址推断一个有意义的片段：优先父目录名，其次文件名，最后域名 */
function titleFromUrl(url) {
  try {
    const u = new URL(url);
    const segs = u.pathname.split('/').filter(Boolean).map(safeDecode);
    const file = (segs.pop() || '').replace(/\.[a-z0-9]{2,5}$/i, '');
    const picked = [];

    if (file && file.length >= 4 && !GENERIC_NAME.test(file) && !WEAK_SEGMENT.test(file)) picked.push(file);

    for (let i = segs.length - 1; i >= 0 && picked.length < 2; i--) {
      const seg = segs[i].trim();
      if (seg.length < 4 || GENERIC_NAME.test(seg) || WEAK_SEGMENT.test(seg)) continue;
      picked.push(seg);
    }
    if (!picked.length) picked.push(hostOf(url) || 'video');
    const joined = picked.map(cleanSegment).filter(Boolean).join('-');
    return joined || hostOf(url) || 'video';
  } catch (_) {
    return 'video';
  }
}

/** 播放页 HTML 的 <title> */
function titleFromHtml(html) {
  const m = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(html || '');
  return m ? cleanTitle(m[1]) : '';
}

/**
 * 统一出口：标题 + 可选清晰度 + 时间戳 + 扩展名
 * buildFilename({ title, ext: 'ts', hint: '1080p' }) -> 罪恶拼图 第08集 1080p 20261207-1325.ts
 */
function buildFilename({ title, ext, hint, at } = {}) {
  const base = cleanTitle(title) || 'video';
  const parts = [base];
  if (hint) parts.push(String(hint).replace(/[^\w\u4e00-\u9fa5]/g, ''));
  parts.push(stampName(at));
  let name = parts.filter(Boolean).join(' ').replace(/[\\/:*?"<>|]/g, ' ');
  if (name.length > 150) name = [...name].slice(0, 150).join('');
  return `${name}.${(ext || 'webm').replace(/^\./, '')}`;
}

/** 直链下载：尽量沿用远端文件名，太泛就用域名+时间戳兜底。
   无后缀地址（如 /play?id=1）按响应头推断的格式补扩展名。 */
function buildDownloadName({ url, remoteName, ext: extHint, at } = {}) {
  const m = /\.([a-z0-9]{2,5})$/i.exec(remoteName || '');
  const hint = String(extHint || '').replace(/^\./, '').toLowerCase();
  const ext = m ? m[1].toLowerCase() : (/^[a-z0-9]{2,5}$/.test(hint) ? hint : 'mp4');
  const bare = cleanSegment((remoteName || '').replace(/\.[a-z0-9]{2,5}$/i, ''));
  if (bare && !GENERIC_NAME.test(bare)) {
    return `${bare} ${stampName(at)}.${ext}`;
  }
  return buildFilename({ title: titleFromUrl(url), ext, at });
}
