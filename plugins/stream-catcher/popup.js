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

  renderTasks(s.tasks || []);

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

/* ---------------- 合并任务列表 ---------------- */

const taskEls = new Map();

function fmtTaskState(t) {
  switch (t.status) {
    case 'pending': return { text: '排队中', cls: '' };
    case 'running': return { text: t.pct ? t.pct + '%' : '准备中', cls: '' };
    case 'saving': return { text: '保存中', cls: '' };
    case 'done': return { text: '已完成', cls: 'ok' };
    case 'failed': return { text: '失败', cls: 'err' };
    case 'canceled': return { text: '已取消', cls: '' };
    default: return { text: t.status || '', cls: '' };
  }
}

// 同名任务（同一个站点的多集）光看标题分不出来，补一行「域名/路径末段」
function shortUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    const tail = parts.slice(-2).join('/');
    return `${u.host}${tail ? '/' + tail : ''}${u.search ? '?…' : ''}`;
  } catch (_) {
    return url.length > 48 ? `${url.slice(0, 46)}…` : url;
  }
}

function buildTaskRow(task) {
  const row = document.createElement('div');
  row.className = 'task';
  row.dataset.id = task.id;

  const head = document.createElement('div');
  head.className = 'task-head';

  const name = document.createElement('span');
  name.className = 'task-name';

  const state = document.createElement('span');
  state.className = 'task-state';

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'link';
  cancel.textContent = '取消';
  cancel.onclick = async () => {
    cancel.disabled = true;
    state.textContent = '正在取消…';
    try {
      await send({ type: 'merge/cancel', id: task.id });
    } catch (_) {}
    render();
  };

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'link danger';
  remove.textContent = '删除';
  remove.onclick = async () => {
    remove.disabled = true;
    state.textContent = '正在删除…';
    try {
      await send({ type: 'merge/remove', id: task.id });
    } catch (_) {}
    render();
  };

  head.append(name, state, cancel, remove);

  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  const fill = document.createElement('i');
  bar.appendChild(fill);

  const text = document.createElement('div');
  text.className = 'task-text';

  const sub = document.createElement('div');
  sub.className = 'task-sub';

  row.append(head, sub, bar, text);
  row._els = { name, state, cancel, remove, bar, fill, text, sub };
  return row;
}

function updateTaskRow(row, task) {
  const { name, state, cancel, remove, bar, fill, text, sub } = row._els;
  row.className = 'task ' + (task.status || '');
  name.textContent = task.title || task.url || task.id;
  name.title = task.url || '';
  sub.textContent = shortUrl(task.url);
  const st = fmtTaskState(task);
  state.textContent = st.text;
  state.className = 'task-state' + (st.cls ? ' ' + st.cls : '');
  const active = task.status === 'pending' || task.status === 'running';
  cancel.classList.toggle('hidden', !active);
  // 运行中可以取消，结束后才能删（保存中的已经交给下载器，先不让删）
  const canRemove = !active && task.status !== 'saving';
  remove.classList.toggle('hidden', !canRemove);
  remove.disabled = false;
  bar.setAttribute('aria-valuenow', String(task.pct || 0));
  fill.style.width = (task.pct || 0) + '%';
  text.textContent = task.error ? `${task.text || '失败'}：${task.error}` : (task.text || task.url || '');
}

function renderTasks(list) {
  const box = $('#taskList');
  if (!box) return;
  const ids = new Set(list.map((t) => t.id));
  for (const [id, row] of taskEls) {
    if (!ids.has(id)) {
      row.remove();
      taskEls.delete(id);
    }
  }
  for (const task of list) {
    let row = taskEls.get(task.id);
    if (!row) {
      row = buildTaskRow(task);
      taskEls.set(task.id, row);
      box.appendChild(row);
    }
    updateTaskRow(row, task);
  }

  const active = list.filter((t) => t.status === 'pending' || t.status === 'running' || t.status === 'saving').length;
  const finished = list.length - active;
  const count = $('#taskCount');
  if (count) count.textContent = list.length ? `任务 ${list.length} 个${active ? ` · 进行中 ${active}` : ''}` : '';
  const clear = $('#taskClear');
  if (clear) clear.classList.toggle('hidden', finished === 0);
}

async function clearFinished() {
  const btn = $('#taskClear');
  if (btn) btn.disabled = true;
  try {
    await send({ type: 'merge/clear' });
  } catch (_) {}
  if (btn) btn.disabled = false;
  render();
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

  const parts = raw.split(/[\s,，、;；]+/).filter(Boolean);
  const single = parts.length === 1 ? parts[0] : null;
  const btn = $('#urlGo');
  btn.disabled = true;
  try {
    // 单条且不是 m3u8：仍走「读播放页 → 列候选」的老路径
    if (single && !/\.m3u8(\?|#|$)/i.test(single)) {
      msg.textContent = '正在解析页面；找不到地址会自动在后台打开该页嗅探（最多 15 秒）…';
      const r = await send({ type: 'captureUrl', url: single });
      if (!r || r.ok === false) throw new Error((r && r.error) || '处理失败');
      if (r.kind === 'merge') {
        msg.textContent = r.via === 'sniff' ? '已从页面嗅探到流地址，已加入队列' : '已加入队列，稍后开始合并';
        sigs.candidates = '';
        renderList(listBox, r.candidates || [], 'candidates', msg, '');
        $('#urlInput').value = '';
      } else if (r.kind === 'download') {
        msg.textContent = '已交给浏览器下载：' + r.filename;
        sigs.candidates = '';
        renderList(listBox, [], 'candidates', msg, '');
        $('#urlInput').value = '';
      } else if (r.kind === 'candidates') {
        msg.textContent = `解析出 ${r.candidates.length} 个流地址，点一个加入队列：`;
        sigs.candidates = '';
        renderList(listBox, r.candidates, 'candidates', msg, '');
      }
      return;
    }

    // 批量：去重后入队，串行执行
    const r = await send({ type: 'mergeBatch', text: raw });
    if (!r || r.ok === false) {
      if (hintLicense(r)) return;
      throw new Error((r && r.error) || '入队失败');
    }
    const bits = [`已加入队列 ${r.queued} 个`];
    if (r.dup) bits.push(`跳过重复 ${r.dup} 个`);
    if (r.bad) bits.push(`忽略无法识别 ${r.bad} 个`);
    msg.textContent = bits.join('，') + '，按顺序逐个合并。';
    sigs.candidates = '';
    renderList(listBox, [], 'candidates', msg, '');
    $('#urlInput').value = '';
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
$('#taskClear').addEventListener('click', clearFinished);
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
