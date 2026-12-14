/* 同组卡片的顺序可能变化。只在本机用标题链接识别单卡，不把链接写入 DOM 或规则。 */
(() => {
  'use strict';
  if (globalThis.byokCardRegions) return;

  const { selectorFor, parseCardRule } = globalThis.byokRegionSelectors;
  const HEADINGS = 'h1,h2,h3,h4,h5,h6';
  const ITEM = 'ul > li,ol > li,div > article,section > article';
  const NAVIGATION = 'nav,[role="navigation"],[role="menu"],[role="menubar"]';
  // 超长列表整体跳过，截取前几张会漏掉重复链接。
  const MAX_CARDS = 200;

  function cards(group) {
    if (!group?.isConnected || group.ownerDocument !== document ||
        group.childElementCount < 2 || group.childElementCount > MAX_CARDS ||
        group.closest(NAVIGATION)) return null;
    const items = [...group.children];
    if (!items.every(item => item.matches(ITEM) &&
        item.querySelector(HEADINGS) && item.querySelector('a[href]'))) return null;
    return items;
  }

  function groupFor(el) {
    const item = el?.closest(ITEM);
    const group = item?.parentElement;
    const items = cards(group);
    return items ? {group, item, items} : null;
  }

  // 分类、作者等链接不参与定位。主链接不明确时，不按第一个链接猜测。
  function signature(item) {
    const links = new Set();
    for (const heading of item.querySelectorAll(HEADINGS)) {
      const outer = heading.closest('a[href]');
      if (outer && item.contains(outer)) links.add(outer);
      for (const inner of heading.querySelectorAll('a[href]')) links.add(inner);
    }
    if (links.size !== 1) return '';
    const [link] = links;
    const href = link.getAttribute('href').trim();
    if (!href || /^[?#]/.test(href) || !URL.canParse(href,document.baseURI)) return '';
    const url = new URL(href,document.baseURI);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return '';
    if (url.origin === location.origin && url.pathname === location.pathname) return '';
    return url.origin + url.pathname;
  }

  function hex(bytes) {
    return Array.from(bytes, byte => byte.toString(16).padStart(2,'0')).join('');
  }

  async function fingerprint(salt, path) {
    const bytes = new TextEncoder().encode(salt + path);
    return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  }

  function onlyGroup(selector, group) {
    const found = document.body?.querySelectorAll(selector);
    return found?.length === 1 && found[0] === group;
  }

  function snapshot(group, selector) {
    const items = cards(group);
    if (!items) return null;
    const paths = new Map(items.map(item => [item,signature(item)]));
    if ([...paths.values()].includes('')) return null;
    // 重排不改变卡片身份。插入、替换、改链或出现同构列表时要求重新确认。
    function current() {
      if (group.childElementCount !== paths.size || group.closest(NAVIGATION) ||
          !onlyGroup(selector,group)) return false;
      for (const [item,path] of paths) {
        if (item.parentElement !== group || signature(item) !== path) return false;
      }
      return true;
    }
    return {paths,current};
  }

  async function ruleFor(item) {
    if (!crypto.subtle || !item?.matches(ITEM)) return null;
    const group = item.parentElement;
    const selector = selectorFor(group);
    const view = selector && snapshot(group,selector);
    if (!view) return null;
    const key = view.paths.get(item);
    for (const [other,value] of view.paths) {
      if (other !== item && value === key) return null;
    }
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    try {
      const hash = await fingerprint(salt,key);
      if (!view.current()) return null;
      return {rule:'card:v1:' + salt + ':' + hash + ':' + selector, current:view.current};
    } catch {
      return null;
    }
  }

  async function resolve(rule) {
    const invalid = {matches:new Set(),current:()=>false};
    const parsed = parseCardRule(rule);
    if (!parsed || !crypto.subtle || !document.body) return invalid;
    const {selector,salt,hash} = parsed;
    const groups = document.body.querySelectorAll(selector);
    if (!groups.length) {
      return {matches:new Set(),current:()=>!!document.body && !document.body.querySelector(selector)};
    }
    if (groups.length !== 1) return invalid;
    const view = snapshot(groups[0],selector);
    if (!view) return invalid;
    try {
      const matches = new Set();
      await Promise.all([...view.paths].map(async ([item,path]) => {
        if (await fingerprint(salt,path) === hash) matches.add(item);
      }));
      return {matches,current:view.current};
    } catch {
      return invalid;
    }
  }

  globalThis.byokCardRegions = Object.freeze({ groupFor, signature, ruleFor, resolve });
})();
