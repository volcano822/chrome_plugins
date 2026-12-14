#!/usr/bin/env node
/**
 * 弹窗授权、地址输入和任务交互的浏览器测试。
 *
 * 和 licensing-test.mjs 的分工：
 *   licensing-test  —— 验签与状态机的纯逻辑（vm 里跑 licensing.js）
 *   这个文件        —— 真实 DOM + 真实 popup.js + 真实 800ms 轮询 + 真实验签
 *
 * 重点是反向用例：错误 key、篡改 key、过期 key、别人的 key，必须给出可见的
 * 红色提示，并且提示要在弹窗的定时刷新之后依然存在（否则用户看到的就是"没反应"）。
 *
 * 依赖本机 Chrome，可用 CHROME_BIN 指定。
 */

import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, createSign } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CANDIDATES = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].filter(Boolean);

const CHROME = CANDIDATES.find((p) => existsSync(p));
if (!CHROME) {
  // 没有浏览器就明确跳过，不能让 CI 误判成通过或失败
  console.log('SKIP  未找到 Chrome，跳过弹窗交互测试（可用 CHROME_BIN 指定）');
  process.exit(0);
}

const PLUGIN_DIR = fileURLToPath(new URL('../', import.meta.url));

const b64url = (buf) => Buffer.from(buf).toString('base64url');

/* ---------------- 测试用密钥（每次运行现生成，与生产私钥无关） ---------------- */

function newPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    priv: privateKey,
    pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  };
}

const GOOD = newPair();
const OTHER = newPair(); // 用来模拟"别人签发的 key"

function signWith(pair, payload) {
  const p = b64url(JSON.stringify(payload));
  const sig = createSign('SHA256')
    .update(Buffer.from('SC1.' + p))
    .sign({ key: pair.priv, dsaEncoding: 'ieee-p1363' });
  return 'SC1.' + p + '.' + b64url(sig);
}

const day = 86400000;
const iso = (offsetDays) => new Date(Date.now() + offsetDays * day).toISOString();

const KEYS = {
  valid: signWith(GOOD, { v: 1, id: 'ORD-UI-OK', plan: 'pro', iat: iso(0), exp: iso(365) }),
  forever: signWith(GOOD, { v: 1, id: 'ORD-UI-FOREVER', plan: 'pro', iat: iso(0), exp: null }),
  expired: signWith(GOOD, { v: 1, id: 'ORD-UI-OLD', plan: 'pro', iat: iso(-400), exp: iso(-1) }),
  foreign: signWith(OTHER, { v: 1, id: 'ORD-UI-FAKE', plan: 'pro', iat: iso(0), exp: iso(365) })
};

// 篡改：动签名中段的字符。不能只改最后一位 —— base64 末位含被丢弃的填充位，
// 改了之后解码出的字节可能完全一样，签名依旧有效，用例就会假通过。
{
  const [prefix, payload, sig] = KEYS.valid.split('.');
  const i = Math.floor(sig.length / 2);
  const swapped = sig[i] === 'A' ? 'B' : 'A';
  KEYS.tampered = [prefix, payload, sig.slice(0, i) + swapped + sig.slice(i + 1)].join('.');
}

/* ---------------- 页面桩：真实 licensing.js + 内存 storage ---------------- */

const STUB = `
/* 测桩：把 chrome.* 换成内存实现，其余全部走线上代码 */
window.__installAgoDays = __AGO_DAYS__;
window.__savedKey = __SAVED_KEY__;

const TEST_PUB = '__PUB__';
const store = {};
window.__store = store;

if (window.__installAgoDays != null) {
  store.installAt = Date.now() - window.__installAgoDays * 86400000;
}
if (window.__savedKey) store.licenseKey = window.__savedKey;

function pick(keys) {
  const out = {};
  for (const k of keys) if (k in store) out[k] = store[k];
  return out;
}

window.chrome = {
  storage: {
    local: {
      get: async (q) => {
        if (q == null) return { ...store };
        if (typeof q === 'string') return pick([q]);
        if (Array.isArray(q)) return pick(q);
        const out = {};
        for (const k of Object.keys(q)) out[k] = k in store ? store[k] : q[k];
        return out;
      },
      set: async (o) => { Object.assign(store, o); },
      remove: async (k) => { for (const x of [].concat(k)) delete store[x]; }
    }
  },
  runtime: {
    sendMessage: async (msg) => {
      if (!msg) return { ok: false };
      if (msg.type === 'getState') {
        return {
          recording: false,
          streams: [],
          merge: {},
          license: await getLicenseStatus(TEST_PUB)
        };
      }
      if (msg.type === 'license/activate') return await activateLicense(msg.key, TEST_PUB);
      if (msg.type === 'license/clear') { await clearLicense(); return { ok: true }; }
      return { ok: true };
    }
  },
  tabs: { query: async () => [{ id: 1, url: 'https://example.com/' }], create: async () => {} }
};
`;

const HARNESS = `
/* 驱动真实交互：填 key → 点激活 →（可选）点清除 → 等若干次轮询 → 把结果写进 title */
const CASE = __CASE__;

function snap() {
  const st = document.querySelector('#licState');
  const badge = document.querySelector('#licBadge');
  const input = document.querySelector('#licInput');
  const row = document.querySelector('#licRow');
  return {
    text: st ? st.textContent.trim() : null,
    isErr: st ? st.classList.contains('err') : null,
    badge: badge ? badge.textContent.trim() : null,
    inputInvalid: input ? input.classList.contains('invalid') : null,
    inputValue: input ? input.value : null,
    rowHidden: row ? row.classList.contains('hidden') : null
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const out = { first: null, later: null, afterClear: null, error: null };
  try {
    await sleep(150); // 让首帧 render 完成
    if (CASE.noClick) {
      await sleep(400);
      out.first = snap();
    } else {
      const input = document.querySelector('#licInput');
      input.value = CASE.key;
      input.dispatchEvent(new Event('input'));
      document.querySelector('#licGo').click();
      await sleep(400);
      out.first = snap();
    }

    // 关键：等过至少 3 次 800ms 轮询，看提示会不会被刷掉
    await sleep(2600);
    out.later = snap();

    if (CASE.clearAfter) {
      document.querySelector('#licClear').click();
      await sleep(600);
      out.afterClear = snap();
    }
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  document.title = 'R=' + encodeURIComponent(JSON.stringify(out));
})();
`;

/* ---------------- 单个用例 ---------------- */

function runCase(name, { key = '', agoDays = 0, clearAfter = false, savedKey = null, noClick = false, scenario }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sc-ui-'));
  const html = readFileSync(path.join(PLUGIN_DIR, 'popup.html'), 'utf8');

  for (const f of ['popup.css', 'popup.js', 'licensing-core.js', 'licensing.js']) {
    copyFileSync(path.join(PLUGIN_DIR, f), path.join(dir, f));
  }

  writeFileSync(
    path.join(dir, 'stub.js'),
    STUB.replace('__PUB__', GOOD.pub)
      .replace('__AGO_DAYS__', String(agoDays))
      .replace('__SAVED_KEY__', JSON.stringify(savedKey))
  );
  writeFileSync(
    path.join(dir, 'harness.js'),
    scenario
      ? `(${scenario})().catch(e => ({ error: e.message })).then(out => {
          document.title = 'R=' + encodeURIComponent(JSON.stringify(out));
        });`
      : HARNESS.replace('__CASE__', JSON.stringify({ key, clearAfter, noClick }))
  );

  const pageHtml = html
    .replace(
      '<script src="popup.js"></script>',
      '<script src="stub.js"></script>\n  <script src="popup.js"></script>\n  <script src="harness.js"></script>'
    );
  writeFileSync(path.join(dir, 'case.html'), pageHtml);

  let dom = '';
  try {
    dom = execFileSync(
      CHROME,
      [
        '--headless=new',
        '--disable-gpu',
        '--user-data-dir=' + path.join(dir, 'profile'),
        '--disable-background-networking',
        '--disable-dev-shm-usage',
        '--hide-scrollbars',
        '--no-first-run',
        '--no-default-browser-check',
        '--allow-file-access-from-files',
        '--virtual-time-budget=9000',
        '--window-size=380,600',
        '--dump-dom',
        'file://' + path.join(dir, 'case.html')
      ],
      { encoding: 'utf8', timeout: 60000 }
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const m = dom.match(/<title>R=([^<]*)<\/title>/);
  if (!m) throw new Error(name + '：页面没有回传结果');
  return JSON.parse(decodeURIComponent(m[1]));
}

/* ---------------- 断言 ---------------- */

let pass = 0;
let fail = 0;

function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log('PASS  ' + name + (detail ? '  -> ' + detail : ''));
  } else {
    fail++;
    console.log('FAIL  ' + name + (detail ? '  -> ' + detail : ''));
  }
}

function brief(r) {
  if (!r) return 'null';
  return JSON.stringify(r);
}

/* 浏览器会把 input[type=url] 里的换行去掉。真实 DOM 下验证多行粘贴和按键。 */
{
  const r = runCase('弹窗交互', { agoDays: 9, scenario: async () => {
    const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
    const el = (selector) => document.querySelector(selector);
    const input = el('#urlInput');
    const out = {};
    const original = chrome.runtime.sendMessage;
    const requests = [];
    let result;
    let failState = false;
    let starts = 0;
    chrome.runtime.sendMessage = async (m) => {
      if (m.type === 'getState') {
        if (failState) throw new Error('读取失败');
        const state = await original(m);
        state.saving = true;
        state.tasks = [{ id: 'a', title: '正在合并', status: 'running' }];
        return state;
      }
      if (m.type === 'start') starts++;
      if (m.type === 'merge/cancel') return { ok: false, error: '取消失败' };
      if (m.type === 'captureUrl' || m.type === 'mergeBatch') {
        requests.push(m);
        return result;
      }
      return original(m);
    };
    await wait();
    const skip = el('#skipOtherResolutions');
    out.defaultKeep = !skip.checked;
    skip.click();
    await wait();
    out.savedSkip = window.__store.skipOtherResolutions === true;
    result = { ok: true, kind: 'candidates', candidates: Array.from({ length: 15 }, (_, i) => ({
      url: 'https://cdn.example/' + i + '.m3u8', type: 'm3u8'
    })) };
    input.value = 'https://example.org/watch';
    el('#urlGo').click();
    await wait();
    out.candidates = el('#urlList').children.length;
    out.saving = el('#status').textContent;
    out.fits = document.body.scrollWidth <= 380;

    const batch = 'https://cdn.example/1.m3u8?sig=a,b;c\nhttps://cdn.example/2.m3u8';
    input.value = batch;
    result = { ok: true, kind: 'batch', queued: 2, dup: 1, bad: 1 };
    const enter = (options) => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ...options }));
    enter({ shiftKey: true });
    enter({ isComposing: true });
    out.noSubmit = requests.length === 1;
    enter();
    enter();
    input.value = 'https://example.org/next';
    await wait();
    out.batch = requests.length === 2 && requests[1].type === 'captureUrl' && requests[1].url === batch;
    out.batchMsg = el('#urlMsg').textContent;
    out.keptEdit = input.value.endsWith('/next');
    out.cleared = !el('#urlList').children.length;

    result = { ok: false, code: 'LICENSE_REQUIRED', error: '请激活' };
    input.value = 'https://example.org/1.m3u8';
    el('#urlGo').click();
    await wait();
    out.gated = document.activeElement === el('#licInput') && input.value.endsWith('.m3u8');
    const cancel = el('.task-head button');
    cancel.click();
    await wait();
    out.retry = !cancel.disabled && el('#urlMsg').textContent.includes('取消失败');
    failState = true;
    el('#toggle').click();
    await wait();
    out.starts = starts;
    return out;
  } });
  if (r.error) throw new Error(r.error);
  check('默认保留全部分片，勾选后保存筛选设置', r.defaultKeep && r.savedSkip);
  check('全部候选可见且弹窗不超出 380px', r.candidates === 15 && r.fits, brief(r));
  check('浏览器下载完成前显示保存中', /保存中/.test(r.saving));
  check('Shift+Enter 和输入法确认不会触发提交', r.noSubmit);
  check('完整多行地址只提交一次，显示批量反馈', r.batch && /2.*重复 1.*1/.test(r.batchMsg));
  check('清掉旧候选，保留等待期间新输入的地址', r.cleared && r.keptEdit);
  check('付费操作被拒后保留地址并聚焦授权输入', r.gated);
  check('任务取消失败有反馈且可重试', r.retry);
  check('读取录制状态失败不会误启动录制', r.starts === 0);
}

/* 1. 空输入 */
{
  const r = runCase('空 key', { key: '' });
  check('空 key 给出提示', /请输入合法的 license/.test(r.first.text || ''), brief(r.first));
  check('空 key 提示在轮询后仍在', /请输入合法的 license/.test(r.later.text || ''), brief(r.later));
  check('空 key 输入框标红', r.later.inputInvalid === true);
}

/* 2. 完全不是 key */
{
  const r = runCase('乱码', { key: 'hello-world' });
  check('乱码被拒', /请输入合法的 license/.test(r.later.text || ''), brief(r.later));
  check('乱码提示是红色错误态', r.later.isErr === true);
}

/* 2.1 小写前缀（大小写不敏感，应能激活） */
{
  const r = runCase('小写前缀', { key: 'sc1' + KEYS.valid.slice(3) });
  check('小写前缀也能激活', r.later.badge === '已授权', brief(r.later));
  check('小写前缀激活后显示订单号', /ORD-UI-OK/.test(r.later.text || ''), brief(r.later));
}

/* 2.2 数字 1 打成字母 I */
{
  const r = runCase('字母I', { key: 'SCI.xx.yy' });
  check('字母 I 前缀统一提示', /请输入合法的 license/.test(r.later.text || ''), brief(r.later));
}

/* 2.3 形状像但内容不是 key */
{
  const r = runCase('占位', { key: 'SC1.xx.yy' });
  check('占位内容统一提示', /请输入合法的 license/.test(r.later.text || ''), brief(r.later));
  check('占位内容不会写入授权', r.later.badge !== '已授权');
}

/* 3. 篡改签名 */
{
  const r = runCase('篡改', { key: KEYS.tampered });
  check('篡改 key 被拒', /请输入合法的 license/.test(r.later.text || ''), brief(r.later));
  check('篡改提示在轮询后仍在', /请输入合法的 license/.test(r.later.text || '') && r.later.isErr === true);
  check('篡改后仍是未授权 / 试用', r.later.badge === '未授权' || r.later.badge === '试用中', 'badge=' + r.later.badge);
  check('篡改后 key 未被保存', !/永久授权/.test(r.later.text || ''));
}

/* 4. 别人签发的 key（公钥不匹配） */
{
  const r = runCase('他人签发', { key: KEYS.foreign });
  check('他人签发的 key 被拒', /请输入合法的 license/.test(r.later.text || ''), brief(r.later));
}

/* 5. 带旧到期日的 key：license 无期限，应直接激活 */
{
  const r = runCase('旧到期日', { key: KEYS.expired });
  check('带旧到期日的 key 仍可激活', r.later.badge === '已授权', brief(r.later));
  check('显示永久授权而不是有效期', /永久授权/.test(r.later.text || ''), brief(r.later));
}

/* 6. 有效 key：正向 */
{
  const r = runCase('有效', { key: KEYS.valid });
  check('有效 key 激活成功', r.later.badge === '已授权', brief(r.later));
  check('显示永久授权与订单号', /永久授权/.test(r.later.text || '') && /ORD-UI-OK/.test(r.later.text || ''));
  check('激活后输入框收起', r.later.rowHidden === true);
  check('激活后不再显示错误态', r.later.isErr === false);
}

/* 7. 永久 key */
{
  const r = runCase('永久', { key: KEYS.forever });
  check('永久 key 显示"永久授权"', r.later.badge === '已授权' && /永久授权/.test(r.later.text || ''), brief(r.later));
}

/* 7.1 复制粘贴带了换行与空格 */
{
  const r = runCase('带换行', { key: '\n  ' + KEYS.valid + '  \n' });
  check('首尾带换行/空格仍能激活', r.later.badge === '已授权', brief(r.later));
}

/* 7.2 复制粘贴带中文引号 */
{
  const r = runCase('带引号', { key: '“' + KEYS.valid + '”' });
  check('首尾带中文引号仍能激活', r.later.badge === '已授权', brief(r.later));
}

/* 7.3 半截 key（真实复制事故） */
{
  const r = runCase('半截', { key: KEYS.valid.slice(0, KEYS.valid.length - 20) });
  check('半截 key 统一提示', /请输入合法的 license/.test(r.later.text || ''), brief(r.later));
  check('半截 key 未变成已授权', r.later.badge !== '已授权', 'badge=' + r.later.badge);
}

/* 8. 试用期内激活（之前输入框隐藏的回归点） */
{
  const r = runCase('试用中激活', { key: KEYS.valid, agoDays: 2 });
  check('试用期内也能激活', r.later.badge === '已授权', brief(r.later));
}

/* 9. 激活后清除 */
{
  const r = runCase('清除', { key: KEYS.valid, clearAfter: true });
  check('清除 key 后回到试用/未授权', r.afterClear && (r.afterClear.badge === '试用中' || r.afterClear.badge === '未授权'), brief(r.afterClear));
  check('清除后输入框重新出现', r.afterClear && r.afterClear.rowHidden === false);
}

/* 10. 试用已过期且无 key：什么都不点，只看首帧 */
{
  const r = runCase('试用过期', { agoDays: 9, noClick: true });
  check('试用过期显示未授权', r.later.badge === '未授权', brief(r.later));
  check('试用过期不报错，给出购买提示', /试用已结束/.test(r.later.text || '') && r.later.isErr === false, brief(r.later));
}

/* 10.1 存着一把无效 key 且试用已过期：提示必须是统一那一句 */
{
  const r = runCase('已存无效key', { agoDays: 9, savedKey: 'SC1.xx.yy', noClick: true });
  check('已存无效 key 显示未授权', r.later.badge === '未授权', brief(r.later));
  check('已存无效 key 提示统一为一句', (r.later.text || '').trim() === '请输入合法的 license', brief(r.later));
  check('已存无效 key 时提示是红色', r.later.isErr === true);
}

console.log('');
if (fail === 0) {
  console.log('ALL PASS');
} else {
  console.log(`${fail} 项失败 / ${pass} 项通过`);
  process.exitCode = 1;
}
