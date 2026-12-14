/* 选区脚本和后台共用同一份白名单。选择器里不放 ID、文本、任意属性或位置。 */
(() => {
  'use strict';
  const MAX_DEPTH = 16;
  const MAX_LENGTH = 384;
  const TAGS = new Set([
    'main', 'article', 'section', 'aside', 'nav', 'header', 'footer', 'div', 'p', 'blockquote',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
    'figure', 'figcaption', 'details', 'summary', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th'
  ]);
  const LAYOUT = [
    'main', 'content', 'main-content', 'main-page-content', 'markdown-body', 'prose',
    'article', 'article-body', 'article-content', 'post', 'post-body', 'post-content', 'entry-content',
    'header', 'footer', 'sidebar', 'navigation', 'menu', 'comments', 'comment', 'related', 'toc'
  ];

  function validSelector(selector) {
    if (typeof selector !== 'string' || selector.length > MAX_LENGTH) return false;
    const parts = selector.split(/ ?> ?/);
    return parts.length <= MAX_DEPTH && parts.every(part => {
      const [tag, ...classes] = part.split('.');
      return TAGS.has(tag) && classes.every(name => LAYOUT.includes(name));
    });
  }

  // 单卡标记本身不能传给 DOM，只能用其中已验证的组选择器定位列表。
  function parseCardRule(rule) {
    if (typeof rule !== 'string') return null;
    const match = /^card:v1:([0-9a-f]{32}):([0-9a-f]{64}):(.+)$/.exec(rule);
    if (!match || !validSelector(match[3])) return null;
    const [, salt, hash, selector] = match;
    const group = selector.split(/ ?> ?/).at(-1).split('.')[0];
    return ['ul', 'ol', 'div', 'section'].includes(group) ? { salt, hash, selector } : null;
  }

  function selectorFor(element) {
    if (!element?.isConnected || element.ownerDocument !== globalThis.document) return '';
    let selector = '';
    let node = element;
    for (let depth = 0; depth < MAX_DEPTH && TAGS.has(node?.localName); depth++) {
      const classes = LAYOUT.filter(name => node.classList.contains(name));
      const part = [node.localName, ...classes].join('.');
      selector = selector ? part + ' > ' + selector : part;
      if (selector.length > MAX_LENGTH) break;
      // 隐藏的同结构节点也算匹配，避免改版或切换窗口宽度后指向另一份内容。
      // 段落和普通容器尽量保留有意义的父级，避免下一页恰好也只有一个 p。
      const anchored = classes.length || node.matches('main,section,article,aside,nav,header,footer') ||
        (node.parentElement === document.body && node.localName === 'div');
      if (anchored) {
        const matches = document.body.querySelectorAll(selector);
        if (matches.length === 1 && matches[0] === element) return selector;
      }
      node = node.parentElement;
    }
    return '';
  }

  globalThis.byokRegionSelectors = Object.freeze({ selectorFor, validSelector, parseCardRule });
})();
