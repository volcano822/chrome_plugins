/* 视频流抓取器 · 弹窗逻辑 */

const $ = (sel) => document.querySelector(sel);

let timer = null;
const sigs = { sniffed: '', candidates: '' };

/* 授权卡片的本机提示（激活失败、空输入）。
   弹窗每 800ms 会刷新一次状态，没有这个变量的话错误文案会被立刻冲掉，
   表现就是"点了没反应"。 */
let licFlash = null;

function flashLic(text) {
  licFlash = { text, until: Date.now() + 12000 };
  const el = $('#licState');
  if (el) {
    el.textContent = text;
    el.classList.add('err');
  }
}

function fmtSize(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return v.toFixed(v >= 100 || i === 0 ? 0 : 1) + ' ' + u[i];
}

function fmtDur(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

async function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

/* 被授权闸门拦下时，把注意力引到授权卡片，而不是只丢一行红字 */
function hintLicense(r) {
  if (!r || r.code !== 'LICENSE_REQUIRED') return false;
  $('#licCard').classList.add('needs-key');
  $('#licState').textContent = r.error || '试用已结束，录制与合并需要 license';
  const input = $('#licInput');
  if (input) input.focus();
  return true;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function makeItem(item, statusEl) {
  const row = document.createElement('div');
  row.className = 'item';

  const u = document.createElement('div');
  u.className = 'u';
  u.textContent = item.url.length > 110 ? item.url.slice(0, 110) + '…' : item.url;
  u.title = item.url;

  const ops = document.createElement('div');
  ops.className = 'ops';

  const tag = document.createElement('span');
  tag.className = 'tag';
  tag.textContent = item.type;
  ops.appendChild(tag);

  const copy = document.createElement('button');
  copy.className = 'link';
  copy.textContent = '复制地址';
  copy.onclick = async () => {
    await navigator.clipboard.writeText(item.url);
    if (statusEl) statusEl.textContent = '已复制地址';
  };
  ops.appendChild(copy);

  if (item.type === 'm3u8') {
    const merge = document.createElement('button');
    merge.className = 'link';
    merge.textContent = '下载并合并';
    merge.onclick = async () => {
      if (statusEl) statusEl.textContent = '';
      const r = await send({ type: 'merge', url: item.url, title: item.title });
      if (r && r.ok === false && statusEl && !hintLicense(r)) statusEl.textContent = r.error;
    };
    ops.appendChild(merge);
  }

  row.appendChild(u);
  row.appendChild(ops);
  return row;
}

function renderList(box, list, key, statusEl, emptyText) {
  const sig = list.map((x) => x.url).join('|');
  if (sig === sigs[key]) return; // 没变化就不重建，避免打断点击
  sigs[key] = sig;

  box.innerHTML = '';
  if (!list.length) {
    if (emptyText) {
      const p = document.createElement('p');
      p.className = 'empty';
      p.textContent = emptyText;
      box.appendChild(p);
    }
    return;
  }
  list.slice(0, 12).forEach((item) => box.appendChild(makeItem(item, statusEl)));
}

/* ---------------- 渲染状态 ---------------- */

async function render() {
  let s;
  try {
    s = await send({ type: 'getState' });
  } catch (e) {
    $('#msg').textContent = '后台未就绪，请重新加载扩展：' + ((e && e.message) || e);
    return;
  }
  if (!s) return;

  const rec = !!s.recording;
  const badge = $('#badge');
  badge.textContent = rec ? '录制中' : '待机';
  badge.className = 'badge' + (rec ? ' on' : '');

  const btn = $('#toggle');
  btn.textContent = rec ? '停止录制并保存' : '开始录制';
  btn.className = 'primary' + (rec ? ' danger' : '');

  if (rec) {
    $('#status').textContent = `已录 ${fmtDur((Date.now() - s.startedAt) / 1000)} · ${fmtSize(s.bytes)}`;
  } else if (s.error) {
    $('#status').textContent = s.error;
  } else if (s.lastSaved) {
    $('#status').textContent = '已保存：' + s.lastSaved;
  } else {
    $('#status').textContent = '尚未开始录制';
  }

  const m = s.merge || {};
  if (m.running || (m.pct > 0 && m.text)) {
    $('#mergeBox').classList.remove('hidden');
    $('#bar').style.width = (m.pct || 0) + '%';
    $('#bar').parentElement.setAttribute('aria-valuenow', String(m.pct || 0));
    $('#mergeText').textContent = m.text || '';
  } else {
    $('#mergeBox').classList.add('hidden');
  }

  renderList($('#streams'), s.streams || [], 'sniffed', $('#msg'), '在当前标签页播放视频后，点击“重新检测”');

  renderLicense(s.license);
}

/* ---------------- 授权 ---------------- */

function renderLicense(lic) {
  if (!lic) return;
  const badge = $('#licBadge');
  const text = $('#licState');
  const row = $('#licRow');
  const clear = $('#licClear');

  let msg = '';
  let isErr = false;

  if (lic.state === 'licensed') {
    badge.textContent = '已授权';
    badge.className = 'badge ok';
    msg = '永久授权' + (lic.orderId ? ' · 订单 ' + lic.orderId : '');
    row.classList.add('hidden');
    clear.classList.remove('hidden');
  } else if (lic.state === 'trial') {
    badge.textContent = '试用中';
    badge.className = 'badge';
    msg = '试用剩余 ' + lic.remaining + ' 天，功能不受限制';
    // 试用期内也要能激活：买了 key 随时粘进来，不用等试用结束
    row.classList.remove('hidden');
    clear.classList.add('hidden');
  } else {
    badge.textContent = '未授权';
    badge.className = 'badge warn';
    msg = lic.invalidReason || '试用已结束，录制与合并需要 license';
    isErr = !!lic.invalidReason;
    row.classList.remove('hidden');
    clear.classList.toggle('hidden', !lic.invalidReason);
  }

  // 本机提示优先，扛住定时刷新；激活成功后（licensed）自然让位
  if (lic.state !== 'licensed' && licFlash && Date.now() < licFlash.until) {
    msg = licFlash.text;
    isErr = true;
  }

  text.textContent = msg;
  text.classList.toggle('err', isErr);
}

async function activate() {
  const input = $('#licInput');
  const key = input.value.trim();
  licFlash = null;

  if (!key) {
    input.classList.add('invalid');
    input.focus();
    flashLic('请输入合法的 license');
    return;
  }

  const btn = $('#licGo');
  btn.disabled = true;
  try {
    const r = await send({ type: 'license/activate', key });
    if (!r || r.ok === false) throw new Error((r && r.error) || '激活失败');
    input.value = '';
    input.classList.remove('invalid');
    $('#licCard').classList.remove('needs-key');
    licFlash = null;
    await render();
  } catch (e) {
    input.classList.add('invalid');
    input.focus();
    flashLic(String((e && e.message) || e));
  } finally {
    btn.disabled = false;
  }
}

function buy() {
  send({ type: 'license/buy' }).catch(() => {});
}

async function clearKey() {
  licFlash = null;
  $('#licInput').classList.remove('invalid');
  try {
    await send({ type: 'license/clear' });
  } finally {
    render();
  }
}

/* ---------------- 合并并发设置 ---------------- */

const CONC_VALUES = [1, 2, 4, 6, 8];

async function initConcurrency() {
  const sel = $('#conc');
  if (!sel) return;
  try {
    const { concurrency } = await chrome.storage.local.get('concurrency');
    const v = CONC_VALUES.includes(Number(concurrency)) ? Number(concurrency) : 4;
    sel.value = String(v);
  } catch (_) {
    sel.value = '4';
  }
  sel.addEventListener('change', async () => {
    const v = Number(sel.value) || 4;
    try {
      await chrome.storage.local.set({ concurrency: v });
      $('#urlMsg').textContent = `合并并发已设为 ${v}（下一次合并生效）`;
    } catch (e) {
      $('#urlMsg').textContent = '保存失败：' + String((e && e.message) || e);
    }
  });
}

/* ---------------- 交互 ---------------- */

async function toggle() {
  $('#msg').textContent = '';
  const s = await send({ type: 'getState' }).catch(() => null);
  const btn = $('#toggle');
  btn.disabled = true;
  try {
    if (s && s.recording) {
      const r = await send({ type: 'stop' });
      if (r && r.ok === false) $('#msg').textContent = r.error;
    } else {
      const tab = await getActiveTab();
      if (!tab || !tab.id) throw new Error('拿不到当前标签页');
      const r = await send({
        type: 'start',
        tabId: tab.id,
        mimeType: $('#codec').value,
        bitrate: Number($('#bitrate').value)
      });
      if (r && r.ok === false) {
        if (hintLicense(r)) return;
        throw new Error(r.error);
      }
    }
  } catch (e) {
    $('#msg').textContent = String((e && e.message) || e);
  } finally {
    btn.disabled = false;
    render();
  }
}

async function captureUrl() {
  const raw = $('#urlInput').value.trim();
  const msg = $('#urlMsg');
  const listBox = $('#urlList');
  msg.textContent = '';
  if (!raw) {
    msg.textContent = '先粘贴一个地址';
    return;
  }
  const btn = $('#urlGo');
  btn.disabled = true;
  msg.textContent = '处理中…';
  try {
    const r = await send({ type: 'captureUrl', url: raw });
    if (!r || r.ok === false) throw new Error((r && r.error) || '处理失败');
    if (r.kind === 'merge') {
      msg.textContent = '已开始合并：' + r.target;
      renderList(listBox, r.candidates || [], 'candidates', msg, '');
    } else if (r.kind === 'download') {
      msg.textContent = '已交给浏览器下载：' + r.filename;
      renderList(listBox, [], 'candidates', msg, '');
    } else if (r.kind === 'candidates') {
      msg.textContent = `解析出 ${r.candidates.length} 个流地址，选一个：`;
      sigs.candidates = '';
      renderList(listBox, r.candidates, 'candidates', msg, '');
    }
  } catch (e) {
    msg.textContent = String((e && e.message) || e);
  } finally {
    btn.disabled = false;
    render();
  }
}

$('#toggle').addEventListener('click', toggle);
$('#refresh').addEventListener('click', () => { $('#msg').textContent = ''; sigs.sniffed = ''; render(); });
$('#urlGo').addEventListener('click', captureUrl);
$('#licGo').addEventListener('click', activate);
$('#licBuy').addEventListener('click', buy);
$('#licClear').addEventListener('click', clearKey);
$('#licInput').addEventListener('input', () => {
  licFlash = null;
  $('#licInput').classList.remove('invalid');
});
$('#licInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') activate();
});
$('#urlInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') captureUrl();
});

render();
initConcurrency();
timer = setInterval(render, 800);
window.addEventListener('unload', () => clearInterval(timer));
