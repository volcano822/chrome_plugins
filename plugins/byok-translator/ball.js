/* 悬浮球从 data-byok-state 读取翻译进度，不读取网页正文。 */
(() => {
  if (window.__byokBallLoaded) return;
  window.__byokBallLoaded = true;

  const HOST_ID = 'byok-ball-host';
  const SIZE = 36;
  let host = null;
  let root = null;
  let btn = null;
  let menu = null;
  let toggleItem = null;
  let optionsItem = null;
  let feedbackItem = null;
  let badge = null;
  let panel = null;
  let panelState = null;
  let panelToggleLabel = null;
  let panelToggleHint = null;
  let panelTimer = 0;
  let toast = null;
  let toastTimer = 0;
  let enabled = false;
  let localBusy = false;
  let suppressClick = false;
  let drag = null;
  let state = { active: false, busy: false, done: 0 };
  let outsideBound = false;
  let observerBound = false;

  const send = async (payload) => {
    try {
      return await chrome.runtime.sendMessage(payload);
    } catch {
      return null;
    }
  };

  function readState() {
    const raw = document.documentElement.getAttribute('data-byok-state');
    if (!raw) {
      state = { active: false, busy: false, done: 0 };
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      state = {
        active: !!parsed.active,
        busy: !!parsed.busy,
        done: Number.isFinite(parsed.done) ? Math.max(0, Math.floor(parsed.done)) : 0
      };
    } catch {
      state = { active: false, busy: false, done: 0 };
    }
  }

  function update() {
    if (!host) return;
    const active = state.active;
    const busy = localBusy || state.busy;
    const done = active ? state.done : 0;
    const label = busy ? '翻译中' : active ? '还原原文' : '翻译正文';
    btn.classList.toggle('active', active);
    btn.classList.toggle('busy', busy);
    btn.querySelector('.label').textContent = label;
    btn.setAttribute('aria-label', active && done ? `${label}，已翻译 ${done} 段` : label);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.setAttribute('aria-busy', busy ? 'true' : 'false');
    btn.title = label;
    if (badge) {
      badge.textContent = done > 99 ? '99+' : String(done);
      badge.hidden = !active || done <= 0;
      badge.setAttribute('aria-label', done > 0 ? `已翻译 ${done} 段` : '');
    }
    if (toggleItem) toggleItem.querySelector('.label').textContent = active ? '还原原文' : busy ? '停止翻译' : '翻译正文';
    if (panel) panel.dataset.state = busy ? 'busy' : active ? 'active' : 'idle';
    if (panelState) panelState.textContent = busy ? '翻译中…' : active ? (done ? `已译 ${done} 段` : '已开启') : '待译';
    if (panelToggleLabel) panelToggleLabel.textContent = label;
    if (panelToggleHint) panelToggleHint.textContent = busy ? '点击停止' : active ? '移除译文' : '随滚动翻译';
  }

  function setPosition(x, y) {
    if (!host) return;
    const maxX = Math.max(0, window.innerWidth - SIZE);
    const maxY = Math.max(0, window.innerHeight - SIZE);
    host.style.setProperty('left', Math.min(maxX, Math.max(0, x)) + 'px', 'important');
    host.style.setProperty('top', Math.min(maxY, Math.max(0, y)) + 'px', 'important');
    host.style.setProperty('right', 'auto', 'important');
    host.style.setProperty('bottom', 'auto', 'important');
    host.style.setProperty('transform', 'none', 'important');
  }

  // 面板优先向侧面展开，空间不足时改到上方或下方。
  function placeOverlay(el) {
    if (!host || !el || el.hidden) return;
    const gap = 10;
    const inset = 6;
    const r = host.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const leftFits = r.left >= w + gap + inset;
    const rightFits = window.innerWidth - r.right >= w + gap + inset;
    const side = el === panel && (leftFits || rightFits);
    let x = side ? (leftFits ? r.left - w - gap : r.right + gap) : r.left + (r.width - w) / 2;
    let y = side ? r.top + (r.height - h) / 2 :
      (r.top >= h + gap + inset ? r.top - h - gap : r.bottom + gap);
    x = Math.max(inset, Math.min(x, window.innerWidth - w - inset));
    y = Math.max(inset, Math.min(y, window.innerHeight - h - inset));
    el.style.left = x - r.left + 'px';
    el.style.top = y - r.top + 'px';
    el.style.right = 'auto';
    el.style.bottom = 'auto';
  }

  function showToast(text) {
    if (!toast) return;
    toast.textContent = text;
    toast.hidden = false;
    placeOverlay(toast);
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (!toast) return;
      toast.classList.remove('show');
      toast.hidden = true;
    }, 4200);
  }

  function menuItems() {
    if (!menu) return [];
    return [...menu.querySelectorAll('button[role="menuitem"]')];
  }

  function closeMenu(restoreFocus = false) {
    if (menu) menu.hidden = true;
    if (restoreFocus && btn) {
      btn.focus();
      setPanelOpen(false);
    }
  }

  function setPanelOpen(open) {
    if (!panel) return;
    if (open && menu && !menu.hidden) return;
    clearTimeout(panelTimer);
    if (open) placeOverlay(panel);
    panel.classList.toggle('open', !!open);
    panel.inert = !open;
    panel.setAttribute('aria-hidden', open ? 'false' : 'true');
    if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function schedulePanelClose(delay = 180) {
    clearTimeout(panelTimer);
    panelTimer = setTimeout(() => {
      if (!host || !panel) return;
      const active = root ? root.activeElement : null;
      if (panel.contains(active) || panel.matches(':hover')) return;
      setPanelOpen(false);
    }, delay);
  }

  function openMenu(focusFirst = false) {
    if (!host || !menu) return;
    setPanelOpen(false);
    menu.hidden = false;
    placeOverlay(menu);
    if (focusFirst) {
      const items = menuItems();
      if (items[0]) items[0].focus();
    }
  }

  async function toggle() {
    if (localBusy) return;
    closeMenu();
    const wasActive = state.active;
    localBusy = true;
    update();
    const res = await send({ type: 'byok:toggle', action: wasActive ? 'stop' : 'start' });
    localBusy = false;
    if (!res || res.ok === false) {
      const message = (res && res.error) || '操作失败，请刷新页面后重试';
      showToast(message);
    }
    readState();
    update();
  }

  function ensure() {
    if (!enabled || host) return;
    if (!document.documentElement) return;

    const stale = document.getElementById(HOST_ID);
    if (stale?.dataset.byokUi === '1') stale.remove();

    const el = document.createElement('div');
    el.id = HOST_ID;
    el.setAttribute('data-byok-ui', '1');
    el.style.cssText =
      'position:fixed!important;right:6px!important;top:50%!important;bottom:auto!important;' +
      'transform:translateY(-50%)!important;' +
      'z-index:2147483647!important;width:36px!important;height:36px!important;';
    const shadow = el.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; }
        .wrap { position: relative; width: 36px; height: 36px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
        .ball {
          position: absolute; right: 0; bottom: 0;
          display: flex; align-items: center; justify-content: center; gap: 0;
          width: 36px; height: 36px; padding: 0;
          border: 1px solid rgba(255,255,255,.3); border-radius: 50%;
          background: linear-gradient(145deg,#3374e6,#1d4ed8); color: #fff;
          box-shadow: inset 0 1px 0 rgba(255,255,255,.3), 0 10px 26px rgba(15,23,42,.32);
          cursor: grab; touch-action: none; user-select: none; overflow: visible;
          transition: transform .15s ease, background .2s ease, box-shadow .2s ease;
        }
        .ball:hover { transform: translateY(-1px); background: linear-gradient(145deg,#2f6fe0,#1e3a8a); box-shadow: inset 0 1px 0 rgba(255,255,255,.3), 0 14px 32px rgba(15,23,42,.36); }
        .ball:active { cursor: grabbing; transform: scale(.96); }
        .ball:focus-visible { outline: 3px solid rgba(147,197,253,.95); outline-offset: 3px; }
        .ball.active { background: linear-gradient(145deg,#12a89a,#0d6b62); border-color: rgba(255,255,255,.35); }
        .ball.active:hover { background: linear-gradient(145deg,#0e988c,#0a5a54); box-shadow: inset 0 1px 0 rgba(255,255,255,.3), 0 14px 32px rgba(15,118,110,.34); }
        .ball.busy::after { content: ""; position: absolute; inset: -5px; border-radius: inherit; border: 2px solid rgba(255,255,255,.62); border-top-color: transparent; animation: byok-ball-spin .8s linear infinite; }
        .glyph { position: relative; z-index: 1; display: block; flex: 0 0 auto; width: 18px; height: 18px; }
        .ball .label { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; border: 0; }
        .badge { position: absolute; top: -4px; right: -4px; z-index: 2; display: grid; place-items: center; min-width: 16px; height: 16px; padding: 0 4px; border: 2px solid #0d6b62; border-radius: 999px; background: #fff; color: #0d6b62; font: 800 8px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
        .badge[hidden] { display: none; }
        .panel, .menu, .toast { max-height: calc(100vh - 12px); overflow: auto; }
        .panel {
          position: absolute; z-index: 4;
          width: 238px; max-width: calc(100vw - 12px); padding: 8px;
          border: 1px solid #e2e8f0; border-radius: 15px; background: #fff; color: #0f172a;
          box-shadow: 0 18px 46px rgba(15,23,42,.2);
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
          opacity: 0; visibility: hidden; pointer-events: none;
          transform: translateY(3px);
          transition: opacity .16s ease, transform .18s cubic-bezier(.2,.8,.2,1), visibility .16s;
        }
        .panel.open { opacity: 1; visibility: visible; pointer-events: auto; transform: none; }
        .panel-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 6px 8px; }
        .panel-brand { display: flex; align-items: center; gap: 6px; color: #334155; font: 800 10px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; letter-spacing: .02em; }
        .panel-brand::before { content: ""; display: block; flex: none; width: 6px; height: 6px; border-radius: 50%; background: #94a3b8; }
        .panel[data-state="active"] .panel-brand::before { background: #0d6b62; }
        .panel[data-state="busy"] .panel-brand::before { background: #2563eb; animation: byok-panel-pulse 1.1s ease-in-out infinite; }
        .panel-state { color: #94a3b8; font: 700 9px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; white-space: nowrap; }
        .panel-primary {
          display: flex; align-items: center; gap: 10px; width: 100%; padding: 10px;
          border: 1px solid #dbe4f2; border-radius: 11px; background: #f5f8fe; color: #0f172a;
          text-align: left; cursor: pointer; transition: background .14s ease, border-color .14s ease;
        }
        .panel-primary:hover { background: #eaf1fd; border-color: #c7d8f5; }
        .panel-primary:focus-visible { outline: 3px solid rgba(37,99,235,.26); outline-offset: 1px; }
        .panel-primary .ico { display: grid; place-items: center; flex: none; width: 30px; height: 30px; border-radius: 9px; background: #2563eb; color: #fff; }
        .panel-primary .ico svg { width: 16px; height: 16px; }
        .panel-primary .copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
        .panel-primary strong { font: 800 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
        .panel-primary small { overflow: hidden; color: #7b8798; font: 500 9.5px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; text-overflow: ellipsis; white-space: nowrap; }
        .panel[data-state="active"] .panel-primary { border-color: #c6e4df; background: #f0faf8; }
        .panel[data-state="active"] .panel-primary .ico { background: #0d6b62; }
        .panel-links { display: grid; grid-template-columns: repeat(3,1fr); gap: 5px; margin-top: 7px; }
        .panel-links button {
          display: flex; align-items: center; justify-content: center; gap: 4px; padding: 8px 4px;
          border: 1px solid transparent; border-radius: 9px; background: transparent; color: #5f6b7a;
          font: 700 9.5px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
          cursor: pointer; white-space: nowrap; transition: background .12s ease, color .12s ease;
        }
        .panel-links button:hover { background: #f1f5f9; color: #0f172a; }
        .panel-links button:focus-visible { outline: 3px solid rgba(37,99,235,.26); outline-offset: -1px; background: #f1f5f9; }
        .panel-links svg { flex: none; width: 14px; height: 14px; color: #64748b; }
        .menu { position: absolute; z-index: 2; width: min(200px, calc(100vw - 12px)); padding: 6px; border: 1px solid #e2e8f0; border-radius: 14px; background: #fff; color: #0f172a; box-shadow: 0 16px 40px rgba(15,23,42,.18); font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
        .menu[hidden] { display: none; }
        .menu-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 7px 9px 6px; color: #7b8798; font-size: 9px; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; }
        .menu-head span:last-child { color: #a8b3c1; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-weight: 600; letter-spacing: 0; }
        .menu button { display: flex; align-items: center; gap: 9px; width: 100%; padding: 9px 9px; border: 0; border-radius: 9px; background: transparent; color: inherit; text-align: left; font: inherit; cursor: pointer; white-space: nowrap; transition: background .12s ease; }
        .menu button:hover { background: #f1f5f9; }
        .menu button:focus-visible { outline: 3px solid rgba(37,99,235,.28); outline-offset: -1px; background: #f1f5f9; }
        .menu svg { flex: none; width: 16px; height: 16px; color: #64748b; }
        .toast { position: absolute; right: 0; bottom: 46px; width: max-content; max-width: min(280px, calc(100vw - 12px)); padding: 8px 10px; border: 1px solid rgba(255,255,255,.08); border-radius: 10px; background: #0f172a; color: #f8fafc; box-shadow: 0 12px 28px rgba(15,23,42,.25); font: 12px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; opacity: 0; transform: translateY(4px); transition: opacity .16s ease, transform .16s ease; pointer-events: none; }
        .toast[hidden] { display: none; }
        .toast.show { opacity: 1; transform: translateY(0); }
        @media (prefers-color-scheme: dark) {
          .panel { border-color: #243244; background: #111a2b; color: #f1f5f9; box-shadow: 0 18px 46px rgba(0,0,0,.42); }
          .panel-brand { color: #cbd5e1; }
          .panel-primary { border-color: #2a3a52; background: #172235; color: #f1f5f9; }
          .panel-primary:hover { border-color: #365074; background: #1e2d44; }
          .panel-primary small { color: #94a3b8; }
          .panel[data-state="active"] .panel-primary { border-color: #24504b; background: #132b2a; }
          .panel-links button { color: #94a3b8; }
          .panel-links button:hover, .panel-links button:focus-visible { background: #1e293b; color: #f1f5f9; }
          .panel-links svg { color: #94a3b8; }
          .menu { background: #111a2b; color: #f1f5f9; border-color: #243244; }
          .menu-head { color: #94a3b8; }
          .menu button:hover, .menu button:focus-visible { background: #1e293b; }
          .menu svg { color: #94a3b8; }
        }
        @media (prefers-reduced-motion: reduce) {
          .ball, .panel, .panel-primary, .panel-links button, .menu button, .toast { transition: none; }
          .ball.busy::after, .panel[data-state="busy"] .panel-brand::before { animation: none; }
        }
        @media print { :host { display: none !important; } }
        @keyframes byok-ball-spin { to { transform: rotate(360deg); } }
        @keyframes byok-panel-pulse { 0%, 100% { opacity: .35; } 50% { opacity: 1; } }
      </style>
      <div class="wrap">
        <button class="ball" type="button" aria-label="翻译正文" aria-expanded="false" aria-haspopup="dialog" aria-controls="byok-panel" aria-pressed="false" title="翻译正文">
          <svg class="glyph" viewBox="0 0 64 64" fill="none" aria-hidden="true">
            <g stroke="currentColor" stroke-width="6" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="21" cy="32" r="8.5"/>
              <path d="M29.5 32H47"/>
              <path d="M47 32l-7.5-7.5M47 32l-7.5 7.5"/>
              <path d="M38 32v7"/>
            </g>
          </svg>
          <span class="label">翻译正文</span>
          <span class="badge" hidden>0</span>
        </button>
        <div class="panel" id="byok-panel" role="dialog" aria-label="BYOK翻译控制面板" aria-hidden="true" inert data-state="idle">
          <div class="panel-head">
            <span class="panel-brand">BYOK翻译</span>
            <span class="panel-state">待译</span>
          </div>
          <button class="panel-primary" type="button" data-act="toggle">
            <span class="ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h16M14 6l6 6-6 6"/></svg></span>
            <span class="copy"><strong>翻译正文</strong><small>随滚动翻译</small></span>
          </button>
          <div class="panel-links">
            <button type="button" data-act="sidepanel" title="打开侧边栏"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg><span>侧边栏</span></button>
            <button type="button" data-act="feedback" title="反馈问题"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/><path d="M8 9h8M8 13h5"/></svg><span>反馈</span></button>
            <button type="button" data-act="options" title="打开设置"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h9M17 7h3M4 17h3M11 17h9M8 4v6M16 14v6"/></svg><span>设置</span></button>
          </div>
        </div>
        <div class="menu" role="menu" aria-label="翻译操作" hidden>
          <div class="menu-head"><span>BYOK翻译</span><span>ESC</span></div>
          <button type="button" data-act="toggle" role="menuitem"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h16M14 6l6 6-6 6"/></svg><span class="label">翻译正文</span></button>
          <button type="button" data-act="options" role="menuitem"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 7h9M17 7h3M4 17h3M11 17h9M8 4v6M16 14v6"/></svg><span class="label">设置</span></button>
          <button type="button" data-act="feedback" role="menuitem"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/><path d="M8 9h8M8 13h5"/></svg><span class="label">反馈</span></button>
        </div>
        <div class="toast" role="status" aria-live="polite" hidden></div>
      </div>`;

    btn = shadow.querySelector('.ball');
    menu = shadow.querySelector('.menu');
    panel = shadow.querySelector('.panel');
    panelState = panel.querySelector('.panel-state');
    panelToggleLabel = panel.querySelector('.panel-primary strong');
    panelToggleHint = panel.querySelector('.panel-primary small');
    toggleItem = menu.querySelector('[data-act="toggle"]');
    optionsItem = menu.querySelector('[data-act="options"]');
    feedbackItem = menu.querySelector('[data-act="feedback"]');
    badge = shadow.querySelector('.badge');
    toast = shadow.querySelector('.toast');

    // 只响应可信操作，包括键盘触发的点击。
    shadow.addEventListener('click', (event) => {
      if (!event.isTrusted || !enabled || root !== shadow) event.stopImmediatePropagation();
    }, true);
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (suppressClick) return;
      void toggle();
    });

    btn.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openMenu(false);
    });

    btn.addEventListener('keydown', (event) => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        openMenu(true);
      }
    });

    menu.addEventListener('keydown', (event) => {
      const items = menuItems();
      const active = root ? root.activeElement : document.activeElement;
      const index = items.indexOf(active);
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu(true);
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        const next = (index + step + items.length) % items.length;
        items[next].focus();
      } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        items[event.key === 'Home' ? 0 : items.length - 1].focus();
      }
    });

    toggleItem.addEventListener('click', () => {
      closeMenu(false);
      void toggle();
    });

    optionsItem.addEventListener('click', () => {
      closeMenu(false);
      void send({ type: 'byok:open-options' });
    });

    feedbackItem.addEventListener('click', () => {
      closeMenu(false);
      void send({ type: 'byok:open-feedback' });
    });

    const panelToggle = panel.querySelector('[data-act="toggle"]');
    const panelSide = panel.querySelector('[data-act="sidepanel"]');
    const panelFeedback = panel.querySelector('[data-act="feedback"]');
    const panelOptions = panel.querySelector('[data-act="options"]');

    panelToggle.addEventListener('click', () => { void toggle(); });
    panelSide.addEventListener('click', async () => {
      const res = await send({ type: 'byok:open-sidepanel' });
      if (!res || !res.ok) showToast('无法打开侧边栏，请从扩展图标重试');
      setPanelOpen(false);
    });
    panelFeedback.addEventListener('click', () => {
      void send({ type: 'byok:open-feedback' });
      setPanelOpen(false);
    });
    panelOptions.addEventListener('click', () => {
      void send({ type: 'byok:open-options' });
      setPanelOpen(false);
    });

    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setPanelOpen(false);
      }
    });

    el.addEventListener('mouseenter', () => setPanelOpen(true));
    el.addEventListener('mouseleave', () => schedulePanelClose());
    el.addEventListener('focusin', () => setPanelOpen(true));
    el.addEventListener('focusout', () => {
      setTimeout(() => {
        if (!root || !root.activeElement) schedulePanelClose(0);
      }, 0);
    });

    btn.addEventListener('pointerdown', (event) => {
      if (!event.isTrusted || event.button !== 0) return;
      const rect = el.getBoundingClientRect();
      drag = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, moved: false, captured: false, startStyle: el.getAttribute('style') };
      /* 确认拖动后再捕获指针。 */
    });

    btn.addEventListener('pointermove', (event) => {
      if (!drag || !event.isTrusted) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) > 12) {
        drag.moved = true;
        setPanelOpen(false);
        closeMenu();
        try {
          btn.setPointerCapture(event.pointerId);
          drag.captured = true;
        } catch { /* 指针已失效 */ }
      }
      if (!drag.moved) return;
      event.preventDefault();
      setPosition(drag.left + dx, drag.top + dy);
    });

    btn.addEventListener('pointerup', (event) => {
      if (!drag || !event.isTrusted) return;
      const moved = drag.moved;
      const captured = drag.captured;
      const startStyle = drag.startStyle;
      drag = null;
      if (captured) {
        try { btn.releasePointerCapture(event.pointerId); } catch { /* 指针已失效 */ }
      }
      if (!moved && startStyle !== null) {
        /* 普通点击不应改变悬浮球位置。 */
        host.setAttribute('style', startStyle);
      }
      if (moved) {
        const r = el.getBoundingClientRect();
        if (event.clientX >= r.left && event.clientX <= r.right &&
            event.clientY >= r.top && event.clientY <= r.bottom) setPanelOpen(true);
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 0);
      }
    });

    btn.addEventListener('pointercancel', (event) => {
      if (drag && drag.captured) {
        try { btn.releasePointerCapture(event.pointerId); } catch { /* 指针已失效 */ }
      }
      drag = null;
    });

    document.documentElement.appendChild(el);
    document.documentElement.classList.add('byok-has-ball');
    host = el;
    root = shadow;

    readState();
    update();

    if (!outsideBound) {
      outsideBound = true;
      document.addEventListener('pointerdown', (event) => {
        if (!host) return;
        if (event.composedPath().includes(host)) return;
        closeMenu();
        setPanelOpen(false);
      }, true);
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          closeMenu(false);
          setPanelOpen(false);
        }
      }, true);
    }

    if (!observerBound) {
      observerBound = true;
      new MutationObserver(() => {
        readState();
        update();
      }).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-byok-state']
      });
      window.addEventListener('resize', () => {
        if (!host) return;
        if (host.style.left) {
          const rect = host.getBoundingClientRect();
          setPosition(rect.left, rect.top);
        }
        if (panel?.classList.contains('open')) placeOverlay(panel);
        placeOverlay(menu);
        placeOverlay(toast);
      });
    }
  }

  function remove() {
    if (host) host.remove();
    host = null;
    root = null;
    btn = null;
    menu = null;
    toggleItem = null;
    optionsItem = null;
    feedbackItem = null;
    panel = null;
    panelState = null;
    panelToggleLabel = null;
    panelToggleHint = null;
    badge = null;
    toast = null;
    clearTimeout(panelTimer);
    clearTimeout(toastTimer);
    if (document.documentElement) document.documentElement.classList.remove('byok-has-ball');
  }

  function setEnabled(next) {
    enabled = !!next;
    if (enabled) ensure();
    else remove();
  }

  async function loadConfig(retry = true) {
    const res = await send({ type: 'byok:ball-config' });
    if (res && res.ok) {
      setEnabled(res.enabled !== false);
      return;
    }
    if (!res && retry) {
      setTimeout(() => { void loadConfig(false); }, 800);
      return;
    }
    /* 后台不可用时移除悬浮球。 */
    setEnabled(false);
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'byok:floating-ball') {
      setEnabled(msg.enabled !== false);
    }
    return undefined;
  });

  void loadConfig();
})();
