#!/usr/bin/env node
/**
 * 生成 Chrome 应用商店素材（截图与推广图）。
 *
 * 素材基于真实的 popup.html / popup.css / popup.js 渲染，仅用桩对象替换
 * chrome.* API 与示例数据，保证截图与产品实际界面一致。
 *
 * 依赖：本机安装 Google Chrome。可用 CHROME_BIN 指定可执行文件路径。
 * 用法：node scripts/make-store-assets.mjs
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, cpSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const CHROME =
  process.env.CHROME_BIN ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PLUGIN_DIR = path.resolve(import.meta.dirname, '..');
const OUT_DIR = path.join(PLUGIN_DIR, 'store');

/* ---------------- 弹窗桩数据 ---------------- */

const STUB = `
const DEMO_STREAMS = [
  { url: 'https://cdn.example.com/ep08/index.m3u8', type: 'm3u8', ts: Date.now() },
  { url: 'https://cdn.example.com/ep08/seg_120.ts', type: 'ts', ts: Date.now() },
  { url: 'https://cdn.example.com/ep08/audio.m4a', type: 'm4a', ts: Date.now() }
];

const variant = location.hash.replace('#', '') || 'idle';

const STATES = {
  idle: {
    recording: false,
    streams: DEMO_STREAMS,
    merge: {},
    lastSaved: '示例影片 第08集 1080p 20261207-1530.mp4',
    license: { state: 'trial', remaining: 7, endsAt: '2026-12-14T00:00:00.000Z' }
  },
  record: {
    recording: true,
    startedAt: Date.now() - 192000,
    bytes: 134217728,
    streams: DEMO_STREAMS,
    merge: {},
    license: { state: 'trial', remaining: 7, endsAt: '2026-12-14T00:00:00.000Z' }
  },
  merge: {
    recording: false,
    streams: DEMO_STREAMS,
    merge: { running: true, pct: 68, text: '合并中 68% · 170/249 分片' },
    license: { state: 'trial', remaining: 7, endsAt: '2026-12-14T00:00:00.000Z' }
  }
};

const state = STATES[variant] || STATES.idle;

window.chrome = {
  runtime: {
    sendMessage: async (msg) => (msg && msg.type === 'getState' ? JSON.parse(JSON.stringify(state)) : { ok: true })
  },
  tabs: {
    query: async () => [{ id: 1, title: '示例播放页', url: 'https://media.example.com/watch/894040' }]
  }
};
`;

/* ---------------- 页面模板 ---------------- */

function popupHarness() {
  const html = readFileSync(path.join(PLUGIN_DIR, 'popup.html'), 'utf8');
  // 在 popup.js 之前插入桩脚本，其余 DOM 与样式完全复用线上文件
  return html.replace(
    '<script src="popup.js"></script>',
    '<script src="__stub.js"></script>\n  <script src="popup.js"></script>'
  );
}

function frameHtml({ eyebrow, title, points, shot, shotHeight, bg, accent }) {
  const CARD_H = 716;
  const scale = Math.min(1, CARD_H / shotHeight);
  const cardW = Math.round(380 * scale);
  const cardH = Math.round(shotHeight * scale);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; }
  html, body { width: 1280px; height: 800px; overflow: hidden; }
  body {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 56px;
    padding: 0 84px;
    background: ${bg};
    color: #0f172a;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif;
  }
  body::after {
    content: "";
    position: absolute;
    inset: 0;
    background-image: radial-gradient(circle at 1px 1px, rgba(15, 23, 42, .07) 1px, transparent 0);
    background-size: 26px 26px;
    opacity: .55;
    pointer-events: none;
  }
  .copy { position: relative; z-index: 1; width: 560px; }
  .eyebrow {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 22px;
    padding: 6px 12px;
    border-radius: 999px;
    background: ${accent};
    color: #1d4ed8;
    font-size: 15px;
    font-weight: 600;
    letter-spacing: .02em;
  }
  h1 {
    font-size: 54px;
    line-height: 1.16;
    letter-spacing: -.02em;
    font-weight: 700;
  }
  ul { margin-top: 30px; display: grid; gap: 16px; list-style: none; }
  li {
    position: relative;
    padding-left: 30px;
    color: #334155;
    font-size: 21px;
    line-height: 1.5;
  }
  li::before {
    content: "";
    position: absolute;
    left: 4px;
    top: 12px;
    width: 10px;
    height: 10px;
    border-radius: 3px;
    background: #2563eb;
  }
  .shot {
    position: relative;
    z-index: 1;
    flex: 0 0 auto;
    width: ${cardW}px;
    height: ${cardH}px;
    overflow: hidden;
    border-radius: 18px;
    background: #fff;
    box-shadow: 0 34px 70px -28px rgba(15, 23, 42, .38), 0 4px 12px rgba(15, 23, 42, .08);
    border: 1px solid rgba(15, 23, 42, .07);
  }
  .shot img { display: block; width: 380px; height: auto; transform: scale(${scale}); transform-origin: top left; }
  .foot {
    position: absolute;
    left: 84px;
    bottom: 42px;
    z-index: 1;
    color: #64748b;
    font-size: 15px;
  }
  .foot b { color: #1d4ed8; font-weight: 600; }
</style>
</head>
<body>
  <div class="copy">
    <span class="eyebrow">Stream Catcher</span>
    <h1>${title}</h1>
    <ul>${points.map((p) => `<li>${p}</li>`).join('')}</ul>
  </div>
  <div class="shot"><img src="${shot}" alt=""></div>
  <div class="foot"><b>本地处理</b> · 不上传 · 仅保存你有权保存的内容，请支持正版</div>
</body>
</html>`;
}

function promoHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; }
  html, body { width: 440px; height: 280px; overflow: hidden; }
  body {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 14px;
    background: linear-gradient(135deg, #eff6ff 0%, #dbeafe 55%, #bfdbfe 100%);
    color: #0f172a;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif;
  }
  img.icon { width: 84px; height: 84px; border-radius: 20px; box-shadow: 0 12px 26px -10px rgba(30, 58, 138, .55); }
  h1 { font-size: 27px; letter-spacing: -.01em; font-weight: 700; }
  p { color: #1e40af; font-size: 16px; font-weight: 500; }
  small { color: #64748b; font-size: 13px; }
</style>
</head>
<body>
  <img class="icon" src="icons/icon128.png" alt="">
  <h1>Stream Catcher</h1>
  <p>能播的视频，存成本地文件</p>
  <small>开源 · 本地处理 · 不上传</small>
</body>
</html>`;
}

/* ---------------- 渲染 ---------------- */

function shoot(file, width, height, out, scale = 1) {
  execFileSync(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--allow-file-access-from-files',
      `--force-device-scale-factor=${scale}`,
      `--window-size=${width},${height}`,
      `--screenshot=${out}`,
      `file://${file}`
    ],
    { stdio: 'ignore' }
  );
}

function measureHeight(file, width) {
  // 让页面自己把 body 实际高度写进 title，再读回来，避免猜高度裁切内容
  const title = execFileSync(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--allow-file-access-from-files',
      '--virtual-time-budget=4000',
      '--window-size=' + width + ',900',
      '--dump-dom',
      'file://' + file
    ],
    { encoding: 'utf8' }
  ).match(/<title>h=(\d+)<\/title>/);
  if (!title) throw new Error('无法测量弹窗高度：' + file);
  return Number(title[1]);
}

function pngHeight(file) {
  // 直接读 IHDR，避免引入图像库
  const buf = readFileSync(file);
  return buf.readUInt32BE(20); // IHDR: 16=width, 20=height
}

const work = mkdtempSync(path.join(tmpdir(), 'sc-store-'));
mkdirSync(OUT_DIR, { recursive: true });

// 弹窗：复制真实资源，注入桩
for (const f of ['popup.html', 'popup.css', 'popup.js']) {
  cpSync(path.join(PLUGIN_DIR, f), path.join(work, f));
}
cpSync(path.join(PLUGIN_DIR, 'icons'), path.join(work, 'icons'), { recursive: true });
writeFileSync(path.join(work, '__stub.js'), STUB);
writeFileSync(path.join(work, 'popup.html'), popupHarness());

// 测量用页面：渲染完成后把真实高度写进 title
const measurePage = path.join(work, 'popup-measure.html');
writeFileSync(
  measurePage,
  popupHarness().replace(
    '</body>',
    '<script>setTimeout(() => { document.title = "h=" + document.body.scrollHeight; }, 1200);</script>\n</body>'
  )
);

const shots = {};
for (const variant of ['idle', 'record']) {
  const out = path.join(work, `popup-${variant}.png`);
  const h = measureHeight(`${measurePage}#${variant}`, 380);
  shoot(`${path.join(work, 'popup.html')}#${variant}`, 380, h, out, 2);
  shots[variant] = { path: out, cssHeight: pngHeight(out) / 2 };
}

// 商店截图 1280x800
const pages = [
  {
    slug: 'screenshot-1-detection',
    eyebrow: 'Stream Catcher',
    title: '能播的视频，<br>存成本地文件',
    points: [
      '自动列出当前页面加载的 m3u8、mp4、ts 媒体地址',
      'm3u8 分片按序下载，自动合并成一个文件',
      '也可粘贴播放页或直链，一键交给扩展处理'
    ],
    shot: shots.idle.path,
    shotHeight: shots.idle.cssHeight,
    bg: 'linear-gradient(150deg, #f8fafc 0%, #eef2ff 58%, #e0e7ff 100%)',
    accent: 'rgba(37, 99, 235, .1)'
  },
  {
    slug: 'screenshot-2-recording',
    eyebrow: '边播边录',
    title: '不用等合并，<br>停止即保存',
    points: [
      '录制当前标签页的音视频，分片在解码层完成拼接',
      '进度与已录体积实时可见，最长不限时长',
      '文件名自动带标题、清晰度与时间戳，直接可用'
    ],
    shot: shots.record.path,
    shotHeight: shots.record.cssHeight,
    bg: 'linear-gradient(150deg, #f8fafc 0%, #f1f5ff 58%, #e5ecff 100%)',
    accent: 'rgba(37, 99, 235, .1)'
  }
];

for (const page of pages) {
  const html = path.join(work, `${page.slug}.html`);
  writeFileSync(html, frameHtml(page));
  shoot(html, 1280, 800, path.join(OUT_DIR, `${page.slug}.png`));
}

// 推广小图 440x280
const promo = path.join(work, 'promo.html');
writeFileSync(promo, promoHtml());
shoot(promo, 440, 280, path.join(OUT_DIR, 'promo-440x280.png'));

rmSync(work, { recursive: true, force: true });
console.log('素材已生成：');
for (const f of ['screenshot-1-detection.png', 'screenshot-2-recording.png', 'promo-440x280.png']) {
  console.log('  store/' + f);
}