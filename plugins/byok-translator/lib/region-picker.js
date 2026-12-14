/* 预览不写入规则。调用方在确认后核对引擎、页面和翻译范围。 */
(() => {
  'use strict';
  if (globalThis.byokRegionPicker) return;

  const STYLE = `
    :host {
      all: initial !important; position: fixed !important; inset: 0 !important;
      pointer-events: none !important; z-index: 2147483647 !important;
      overflow: hidden !important; color-scheme: light dark !important;
    }
    * { box-sizing: border-box; }
    .mark {
      position: absolute; background: rgb(37 99 235 / 12%);
      border: 2px solid light-dark(#2563eb, #93c5fd); border-radius: 5px;
    }
    .bar {
      pointer-events: auto; position: absolute; width: max-content;
      overflow: auto; padding: 12px; border-radius: 14px; box-shadow: 0 6px 28px #0003;
      background: light-dark(#fff, #172033); color: light-dark(#172033, #f1f5f9);
      border: 1px solid light-dark(#cbd5e1, #475569);
      font: 14px/1.5 system-ui, "PingFang SC", "Microsoft YaHei", sans-serif;
      overflow-wrap: anywhere;
    }
    .label { margin-top: 2px; color: light-dark(#475569, #cbd5e1); font-size: 13px; }
    .actions { margin-top: 10px; display: flex; gap: 6px; flex-wrap: wrap; }
    button {
      font: inherit; cursor: pointer; color: inherit; background: light-dark(#f1f5f9, #334155);
      padding: 6px 10px; border: 0; border-radius: 7px;
    }
    button[data-action="once"] { color: white; background: #1d4ed8; font-weight: 600; }
    button:disabled { cursor: default; opacity: .55; }
    button:hover:enabled { box-shadow: inset 0 0 0 2px light-dark(#60a5fa, #bfdbfe); }
    button:focus-visible { outline: 2px solid light-dark(#2563eb, #93c5fd); }
  `;

  let cleanup;
  function stop() { cleanup?.(); }

  // 仅本次选择不生成持久规则，防止滚动列表把同一个节点换成另一篇文章。
  function temporaryCard({item, group, signature}, element) {
    return () => item.parentElement === group && item.contains(element) &&
      globalThis.byokCardRegions.signature(item) === signature;
  }

  function start({ isAllowed, label, onSelect, onClose, persistent = true, paragraph = false, initial }) {
    stop();
    const { BLOCK_SELECTOR, FULL_SELECTOR, SKIP_CLOSEST } = globalThis.byokReadingRules;
    const { selectorFor } = globalThis.byokRegionSelectors;
    const page = location.href;
    const controller = new AbortController();
    const { signal } = controller;
    // 选用结构选择器白名单以外的标签，避免把网页上唯一的 div 误判为重复。
    const host = document.createElement('span');
    host.id = 'byok-region-host';
    const root = host.attachShadow({ mode: 'closed' });
    function add(parent, tag, className, text = '') {
      const el = document.createElement(tag);
      el.className = className;
      el.textContent = text;
      parent.append(el);
      return el;
    }
    add(root, 'style', '', STYLE);
    const mark = add(root, 'div', 'mark');
    const bar = add(root, 'div', 'bar');
    const hint = add(bar, 'strong', 'hint');
    hint.setAttribute('role', 'status');
    add(bar, 'div', 'label', label);
    const actions = add(bar, 'div', 'actions');
    function button(action, text) {
      const el = add(actions, 'button', '', text);
      el.type = 'button';
      el.dataset.action = action;
      return el;
    }
    const once = button('once', paragraph ? '翻译这一段' : '仅本次翻译这里');
    const group = !paragraph && button('group', '选整组');
    const back = !paragraph && button('back', '返回单张');
    const parent = !paragraph && button('parent', '选父级');
    const include = !paragraph && persistent && button('include', '以后只译这里');
    const exclude = !paragraph && persistent && button('exclude', '跳过此区域');
    button('cancel', '取消 (Esc)');

    const cards = !paragraph && globalThis.byokCardRegions;
    let selected, hovered, selector, card, preview, fingerprint;
    let revision = 0;
    function allowed(el) {
      return el && document.body?.contains(el) && !el.closest(SKIP_CLOSEST) && isAllowed(el);
    }
    function target(el) {
      if (!(el instanceof Element) || el.closest(SKIP_CLOSEST)) return null;
      let candidate = el.closest(BLOCK_SELECTOR) || el.closest(FULL_SELECTOR);
      if (cards && el.matches('img,picture') && !candidate?.matches('li')) {
        const article = el.closest('article');
        if (article && cards.groupFor(article)?.item === article) candidate = article;
      }
      return allowed(candidate) ? candidate : null;
    }
    function parentOf(el) {
      const candidate = el?.parentElement?.closest(FULL_SELECTOR);
      return allowed(candidate) ? candidate : null;
    }
    // 捏合缩放后，屏幕可见区域可能只是布局视口的一部分。
    function placeBar(rect) {
      const { offsetLeft, offsetTop, width, height } = window.visualViewport;
      const margin = 12;
      bar.style.maxWidth = (width - 2 * margin) + 'px';
      bar.style.maxHeight = (height - 2 * margin) + 'px';
      const box = bar.getBoundingClientRect();
      // 优先停在上下留白较多的一端。空位紧张时让出边距，再尝试左右空位。
      const inset = free => free < 0 ? margin : Math.min(margin, free / 2);
      let x = offsetLeft + (width - box.width) / 2, y = offsetTop + margin;
      if (rect) {
        const above = rect.top - offsetTop, below = offsetTop + height - rect.bottom;
        const spare = Math.max(above, below) - box.height;
        y = above >= below ? offsetTop + inset(spare) : offsetTop + height - box.height - inset(spare);
        if (spare < 0 && rect.left < x + box.width && rect.right > x) {
          const left = rect.left - offsetLeft, right = offsetLeft + width - rect.right;
          if (left >= box.width) x = offsetLeft + inset(left - box.width);
          else if (right >= box.width) x = offsetLeft + width - box.width - inset(right - box.width);
        }
      }
      bar.style.left = x + 'px';
      bar.style.top = y + 'px';
    }
    function draw(moveBar = true) {
      const rect = (selected || hovered)?.getBoundingClientRect();
      if (moveBar) placeBar(selected ? rect : null);
      mark.hidden = !rect;
      if (rect) {
        mark.style.cssText = `left:${rect.left}px; top:${rect.top}px; width:${rect.width}px; height:${rect.height}px`;
      }
    }
    let frame = 0, needsPlacement = false;
    function scheduleDraw(reposition = true) {
      needsPlacement ||= reposition;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (current()) draw(needsPlacement);
        needsPlacement = false;
      });
    }
    const sizes = new ResizeObserver(() => scheduleDraw());
    function paintRule(message, checking = false) {
      if (include) {
        include.hidden = exclude.hidden = !selector && !checking;
        include.disabled = exclude.disabled = !selector;
        const name = preview ? '整组' : card && card.item === selected ? '这张' : '';
        include.textContent = '以后只译' + (name || '这里');
        exclude.textContent = '跳过' + (name || '此区域');
      }
      hint.textContent = message;
    }
    function select(el, message, whole = null) {
      const id = ++revision;
      hovered = null;
      selected = el;
      preview = whole;
      fingerprint = null;
      const info = cards && el && !whole ? cards.groupFor(el) : null;
      card = info && {...info, signature:cards.signature(info.item)};
      const single = !!card && card.item === el;
      selector = el && include && !single ? selectorFor(el) : '';
      once.hidden = !el;
      if (parent) {
        group.hidden = !card || !allowed(card.group);
        group.textContent = card ? '选整组（' + card.items.length + ' 张）' : '选整组';
        back.hidden = !whole;
        parent.hidden = !el || (single && !group.hidden);
        parent.textContent = card && !single ? '选整张' : '选父级';
        parent.disabled = !(card && !single ? allowed(card.item) : parentOf(el));
      }
      const subject = paragraph ? '段落' : '区域';
      const title = whole ? '已选整组，共 ' + whole.items.length + ' 张卡片' :
        single ? '已选单张卡片' : '已选中' + subject;
      if (single && include) {
        paintRule('已选单张卡片，正在核对链接…', true);
        // 切换到其他卡片、整组或关闭后，丢弃迟到的指纹。
        cards.ruleFor(el).catch(() => null).then(result => {
          if (id !== revision || !current()) return;
          if (!validCard()) return select(null, '卡片已变化，请重新选取');
          fingerprint = result?.current() ? result : null;
          selector = fingerprint?.rule || '';
          paintRule(selector ? '已选单张卡片。保存时会在本机记录链接指纹。'
            : '这张卡片无法单独保存。可临时翻译或选整组。');
          draw();
        });
      } else {
        const temporary = include && !selector
          ? card ? '。可临时翻译，或点「选整张」「选整组」。' : '。仅可临时翻译，可选父级重试。'
          : '';
        paintRule(message || (el ? title + temporary : '点击要翻译的' + subject));
      }
      sizes.disconnect();
      sizes.observe(bar);
      if (el) sizes.observe(el);
      draw();
    }

    function validCard() {
      const original = card || preview;
      if (!original) return true;
      const now = cards.groupFor(original.item);
      return now?.group === original.group && now.item === original.item && (!card || now.item.contains(selected)) &&
        cards.signature(now.item) === original.signature &&
        now.items.length === original.items.length && now.items.every((item,i) =>
          item === original.items[i] && (!preview || cards.signature(item) === preview.signatures[i]));
    }
    function validRule() {
      return validCard() && (fingerprint ? fingerprint.current() : selectorFor(selected) === selector);
    }
    function current() {
      if (signal.aborted) return false;
      if (location.href === page && host.parentNode === document.documentElement) return true;
      stop();
      return false;
    }
    function handleAction(event) {
      event.stopPropagation();
      if (!event.isTrusted || !current()) return;
      const action = event.target.dataset.action;
      if (action === 'cancel') return stop();
      if (!action || !selected) return;
      if (!allowed(selected) || !validCard()) return select(null, '区域已变化，请重新选取');
      if (action === 'group' && card && allowed(card.group)) {
        return select(card.group, '', {...card, signatures:card.items.map(item => cards.signature(item))});
      }
      if (action === 'back' && preview) return select(allowed(preview.item) ? preview.item : null);
      if (action === 'parent' && parent) return select(card && selected !== card.item ? card.item : parentOf(selected));
      if (action !== 'once' && (!include || !selector || !validRule())) {
        return select(null, '区域已变化，请重新选取');
      }
      stop();
      const checkCard = action === 'once' && card ? temporaryCard(card, selected) : null;
      onSelect({ element: selected, selector: action === 'once' ? '' : selector, action, validRule, checkCard });
    }
    function intercept(event) {
      if (event.target === host || !current()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.isTrusted && event.type === 'click' && event.button === 0) select(target(event.target));
    }

    document.documentElement.append(host);
    const observer = new MutationObserver(current);
    observer.observe(document.documentElement, { childList: true });
    cleanup = () => {
      cleanup = null;
      observer.disconnect();
      sizes.disconnect();
      cancelAnimationFrame(frame);
      controller.abort();
      host.remove();
      onClose?.();
    };
    actions.addEventListener('click', handleAction, { signal });
    const capture = { capture: true, signal };
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'auxclick', 'dblclick', 'dragstart']) {
      window.addEventListener(type, intercept, capture);
    }
    window.addEventListener('pointermove', event => {
      if (!event.isTrusted || selected || !current()) return;
      const next = target(event.target);
      if (next === hovered) return;
      hovered = next;
      scheduleDraw(false);
    }, capture);
    window.addEventListener('keydown', event => {
      if (!event.isTrusted || event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      stop();
    }, capture);
    const redraw = event => { if (event.isTrusted) scheduleDraw(); };
    for (const type of ['scroll', 'resize', 'popstate', 'hashchange']) window.addEventListener(type, redraw, capture);
    for (const type of ['scroll', 'resize']) window.visualViewport.addEventListener(type, redraw, { signal });
    window.addEventListener('pagehide', event => { if (event.isTrusted) stop(); }, { signal });
    select(target(initial));
  }

  globalThis.byokRegionPicker = Object.freeze({ start, stop });
})();
