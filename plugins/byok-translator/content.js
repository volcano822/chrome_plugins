/* 网页翻译。正文和全页随滚动翻译，按段只处理用户指向的文字。 */

(() => {
  'use strict';
  if (window.__byokTranslateLoaded || !globalThis.byokReadingRules) return;
  window.__byokTranslateLoaded = true;

  const {
    BLOCK_SELECTOR, MAIN_SELECTOR, BLOG_BODY, COMMENT_BODY, PREVIEW_TEXT,
    HERO, SECTION_HEADER, SECTION_SUMMARY, PRODUCT_CONTROLS, FRAME_SELECTOR, REGION_SELECTOR,
    FULL_SELECTOR, EDITABLE, SKIP_INLINE, SKIP_CLOSEST, SKIP_TAGS, MAX_TEXT, MIN_TEXT
  } = globalThis.byokReadingRules;
  // 初筛语言后，再由 Chrome 确认该语言对是否可用。
  const LOCAL_LANGS = new Set([
    'ar', 'bg', 'bn', 'cs', 'da', 'de', 'el', 'en', 'es', 'fi', 'fr', 'he', 'hi',
    'hr', 'hu', 'id', 'it', 'ja', 'kn', 'ko', 'lt', 'mr', 'nl', 'no', 'pl', 'pt',
    'ro', 'ru', 'sk', 'sl', 'sv', 'ta', 'te', 'th', 'tr', 'uk', 'vi', 'zh', 'zh-Hant'
  ]);

  const state = {
    active: false,
    page: '',
    settings: null,
    provider: '',
    providerLabel: '',
    model: '',
    targetLang: 'zh-CN',
    scope: 'main',
    translationStyle: 'line',
    translationScale: 100,
    pointController: null,
    mode: 'bilingual',
    maxChars: 1800,
    concurrency: 2,
    budget: 120000,
    memory: false,
    serverUsage: false,
    blocked: false,
    generation: 0,
    runToken: '',
    hasGlossary: false,
    refreshing: false,
    termsRevision: '',
    io: null,
    mo: null,
    wraps: new Map(),
    cache: new Map(),
    pending: new Map(),
    running: new Map(),
    els: new Map(),
    inflight: new Map(),
    flushTimer: 0,
    repairTimer: 0,
    scanQueue: [],
    scanTimer: 0,
    contentRoot: null,
    region: null,
    regionMissing: false,
    include: '',
    exclude: '',
    includedCard: null,
    excludedCards: null,
    paragraph: '',
    picking: false,
    blogList: false,
    previewSelector: '',
    hero: null,
    seq: 0,
    translators: new Map(),
    stats: { done: 0, failed: 0, skipped: 0, chars: 0, masked: 0, lastError: '' }
  };

  /* 基础工具 */

  const normalize = (input) =>
    String(input == null ? '' : input)
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\s*\n\s*/g, ' ')
      .trim();

  function sendMessage(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, code: 'DISCONNECTED', error: chrome.runtime.lastError.message });
            return;
          }
          resolve(response || { ok: false, code: 'EMPTY', error: '后台没有响应' });
        });
      } catch (error) {
        resolve({ ok: false, code: 'DISCONNECTED', error: String(error && error.message) });
      }
    });
  }

  const { resolveContentRoot, matchesArticle, isReadingText, chatTurn, blockedRole } = globalThis.byokReadingRules.create({
    state, isHiddenNode, isVisible, styleFor, ownText, normalize
  });

  // 缓存仅限本批扫描，结束后释放 DOM 引用。
  let styleCache = null;

  function styleFor(el) {
    if (styleCache) {
      let cached = styleCache.get(el);
      if (!cached) {
        cached = getComputedStyle(el);
        styleCache.set(el, cached);
      }
      return cached;
    }
    return getComputedStyle(el);
  }

  function defaultArticle() {
    return state.scope === 'main' && !state.region;
  }

  // 读屏标签即便完全被裁掉，也可能有正常的宽高和布局矩形。
  function fullyClipped(style) {
    if (style.clip !== 'auto' && (style.position === 'absolute' || style.position === 'fixed')) {
      const [top, right, bottom, left] = style.clip.slice(5, -1).split(',').map(parseFloat);
      if (bottom <= top || right <= left) return true;
    }
    if (!style.clipPath.startsWith('inset(')) return false;
    const sides = style.clipPath.slice(6, -1).split(' round ')[0].split(' ');
    const [top, right = top, bottom = top, left = right] = sides;
    const pixels = (value, size) => value.endsWith('%') ? parseFloat(value) * size / 100 : parseFloat(value);
    const covers = (a, b, size) => {
      // 行内标签的计算宽高可能仍是 auto，纯百分比不依赖尺寸。
      if (a.endsWith('%') && b.endsWith('%')) return parseFloat(a) + parseFloat(b) >= 100;
      return size > 0 && pixels(a, size) + pixels(b, size) >= size;
    };
    return covers(top, bottom, parseFloat(style.height)) || covers(left, right, parseFloat(style.width));
  }

  function isHiddenNode(el, articleHeader, picking, inline = false) {
    const exclude = picking?.exclude ?? state.exclude;
    const excludedCards = picking ? picking.excludedCards : state.excludedCards;
    if (excludedCards?.nodes.has(el)) return true;
    if (el.isContentEditable || el.matches(inline ? SKIP_INLINE : SKIP_CLOSEST) || blockedRole(el) ||
        (exclude && el.matches(exclude))) return true;
    if (!picking && defaultArticle()) {
      if (el.matches('[class*="OverviewTable"]') || (state.hero && el.matches(PRODUCT_CONTROLS))) return true;
      if (el !== articleHeader && el.matches(FRAME_SELECTOR) &&
          !(state.hero && (el === state.hero || el.matches(SECTION_HEADER)))) return true;
    }
    const style = styleFor(el);
    // 折叠面板和移出文档的辅助文字仍可有布局矩形。正常滚动到屏外的文字不受影响。
    if ((['hidden', 'clip'].includes(style.overflowY) && style.height === '0px') ||
        (['hidden', 'clip'].includes(style.overflowX) && style.width === '0px')) {
      // 仅译文模式把纯文本隐藏后，限行标题本身可能高为零，译文仍在它的下一行。
      const original = recByEl.get(el)?.original;
      if (!original || !el.contains(original)) return true;
    }
    if ((style.position === 'absolute' || style.position === 'fixed') &&
        (parseFloat(style.left) < 0 || parseFloat(style.top) < 0)) {
      const rect = el.getBoundingClientRect();
      const fixed = style.position === 'fixed';
      if (rect.right + (fixed ? 0 : window.scrollX) <= 0 || rect.bottom + (fixed ? 0 : window.scrollY) <= 0) return true;
    }
    // 仅供读屏器使用的标签常被裁到 1px，仍然有布局矩形。
    if (fullyClipped(style) ||
        (style.position === 'absolute' && style.overflow === 'hidden' &&
         parseFloat(style.width) <= 1 && parseFloat(style.height) <= 1)) return true;
    // 单行按钮、选项卡和轮播搜索词没有容纳双语的空间。
    if (el.matches('li,a') && (style.fontSize === '0px' ||
        (style.whiteSpace === 'nowrap' && ['hidden','clip'].includes(style.overflowY)))) return true;
    return style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
      style.contentVisibility === 'hidden' || Number(style.opacity) === 0 ||
      (style.webkitTextSecurity && style.webkitTextSecurity !== 'none');
  }

  // 轮播和动画层即使在裁切区域外，也可能有正常的尺寸和透明度。
  function outsideClip(node, parent) {
    const style = styleFor(node);
    if (style.transform === 'none' && style.translate === 'none') return false;
    const { overflowX, overflowY } = styleFor(parent);
    const x = overflowX === 'hidden' || overflowX === 'clip';
    const y = overflowY === 'hidden' || overflowY === 'clip';
    if (!x && !y) return false;
    const rect = node.getBoundingClientRect(), box = parent.getBoundingClientRect();
    return (x && (rect.right <= box.left || rect.left >= box.right)) ||
      (y && (rect.bottom <= box.top || rect.top >= box.bottom));
  }

  // 检查所有祖先。折叠的 details 只显示第一个 summary。
  function isVisible(el, waitForSlide = false, picking) {
    // 只允许文章或主栏自己的标题。作者、日期和站点页眉仍跳过。
    const articleHeader = state.scope === 'main' && el.matches('h1,h2,h3')
      ? el.closest(':is(article,main,[role="main"]) > header:not([role])') : null;
    for (let node = el; node; node = node.parentElement) {
      if (isHiddenNode(node, articleHeader, picking)) return false;
      const parent = node.parentElement;
      if (parent && outsideClip(node, parent)) {
        if (waitForSlide === true) state.io?.observe(el);
        return false;
      }
      if (parent?.tagName === 'DETAILS' && !parent.open &&
          (node.tagName !== 'SUMMARY' || parent.querySelector(':scope > summary') !== node)) return false;
    }
    return el.getClientRects().length > 0;
  }

  // 赋值、邮箱和疑似分隔号码留给后台 lib/privacy.js 整体脱敏。
  // 例如 token=a:1234 被局部编号后，值会短于后台的检测门槛。
  const reserved = [
    /\{\s*\{[^{}]*\}\s*\}/,
    /\b(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*["']?[^\s"'&<>]{6,}/,
    /(?:密码|口令|密钥|秘钥|私钥|令牌)\s*[:=]\s*["']?[^\s"'，。；;]{6,}/,
    // 只在邮箱候选串起点尝试，长单词中不重复扫描。
    /(?<![\w.%+-])[\w.%+-]+@[\w.-]+/,
    // 号码中间可能交替使用空格和连字符。保留相连的整组，避免切开紧邻的下一个号码。
    /(?<!\d)[+-]?(?=\d+[\s-]+\d)(?=0\d{2,3}[\s-]+\d{7}|(?:86[\s-]*)?1[3-9]\d(?:[\s-]*\d){8}|\d(?:[\s-]*\d){14})\d(?:[\s-]*\d)+/
  ];
  // 先识别完整地址、路径和显式公式，再处理独立数字。
  const INLINE_PART = new RegExp([
    new RegExp('(' + reserved.map(re => re.source).join('|') + ')'),
    /\\\((?:(?!\\[()])[^\r\n])+\\\)|(?<![\\$])\$(?![\s$])[^$\r\n]+?(?<!\s)\$(?!\$)/,
    /(?:https?:\/\/|ftp:\/\/|www\.|(?<![\w@.-])(?:[\w-]+\.)+[a-z]{2,}(?=[:/?#]))[^\s<>"'{}，。！？、；（）]+/,
    /(?<=["'])(?:[a-z]:[/\\]|\/|\\\\)[^"'\r\n{}<>]+(?=["'])/,
    /(?<![\w./\\])(?:[a-z]:[/\\]|\/|\\\\)[^\s<>"'{}，。！？、；（）]+/,
    /(?<![\w@.+-])[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:e[+-]?\d+)?[%％]?(?![\w@]|[.-]\w)/
  ].map(re => re.source).join('|'), 'gi');

  function protectText(text, protect) {
    // 与后台相同，只在等长副本中识别全角字符，编号及回填均取原字面值。
    const shadow = text.replace(/[０-９Ａ-Ｚａ-ｚ＠＋－：＿．]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
    let out = '', start = 0;
    for (const match of shadow.matchAll(INLINE_PART)) {
      if (match[1]) continue;
      // 只从末尾剥离标点，长网址中的连续问号不触发正则回溯。
      let end = match.index + match[0].length;
      while (end > match.index && '.,;:!?'.includes(shadow[end - 1])) end--;
      out += text.slice(start, match.index) + protect(text.slice(match.index, end));
      start = end;
    }
    return out + text.slice(start);
  }

  function ownText(el, skipNestedDiv = false, skipLinks = false, picking, codes = []) {
    const inline = [];
    const raw = collectText(el, skipNestedDiv, skipLinks, picking, inline);
    if (raw.length > MAX_TEXT && normalize(raw).length > MAX_TEXT) return '';
    // 网页自带分隔符或编号时，禁止把它们当成扩展生成的标记。
    if (/[⟦⟧]/.test(raw) || inline.some(part => /[⟦⟧]/.test(part))) return '';
    const parts = raw.split('\uFFFC');
    if (parts.length !== inline.length + 1) return '';
    const protect = part => '⟦' + codes.push(part) + '⟧';
    return parts.map((text, i) => (i ? protect(inline[i - 1]) : '') + protectText(text, protect)).join('');
  }

  // 只走一遍译文，允许改变语序，拒绝缺号、重复号、越界和畸形标记。
  function restoreCode(text, codes) {
    if (typeof text !== 'string') return null;
    const seen = new Set();
    let valid = true;
    const result = text.replace(/⟦([1-9]\d*)⟧|[⟦⟧]/g, (_, number) => {
      const index = Number(number) - 1;
      if (!number || index >= codes.length || seen.has(index)) {
        valid = false;
        return '';
      }
      seen.add(index);
      return codes[index];
    });
    return valid && seen.size === codes.length ? result : null;
  }

  function collectText(el, skipNestedDiv, skipLinks, picking, inline) {
    let out = '';
    // 零字号容器内的子元素可以单独设置正常字号。
    const zeroFont = styleFor(el).fontSize === '0px';
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!zeroFont) out += node.nodeValue;
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        // 仅允许读取扩展为“仅译文”模式隐藏的原文。
        const original = originalNodes.get(node);
        if (original && node.childNodes.length === 1 && node.firstChild === original) {
          if (!zeroFont) out += original.nodeValue;
          continue;
        }
        if (node.tagName === 'CODE' || node.matches('math,.math.inline,.math-inline,[role="math"]')) {
          // 只读取短、纯文本、可见的行内片段，跳过块级、语法高亮和隐藏节点。
          if (node.childElementCount || isHiddenNode(node, null, picking, true) || outsideClip(node, el)) continue;
          const style = styleFor(node);
          if (!style.display.startsWith('inline') || style.fontSize === '0px' || !node.getClientRects().length) continue;
          const part = node.textContent;
          if (!part.trim() || part.length > 256 || /[\r\n]/.test(part)) continue;
          inline.push(part);
          out += '\uFFFC';
          continue;
        }
        if (SKIP_TAGS.has(node.tagName.toUpperCase()) || (skipLinks && node.matches('a[href]'))) continue;
        if ((node.tagName === 'DIV' && (skipNestedDiv || node.matches(COMMENT_BODY))) ||
            node.matches(BLOCK_SELECTOR) || isHiddenNode(node, null, picking) || outsideClip(node, el)) continue;
        if (node.tagName === 'DETAILS' && !node.open) continue;
        out += node.tagName === 'BR' ? '\n' : collectText(node, skipNestedDiv, skipLinks, picking, inline);
      }
    }
    return out;
  }

  // 普通段落中的链接保留上下文。导航和侧栏里的独立链接单独翻译。
  function isParagraphDiv(el) {
    if (el.matches(COMMENT_BODY)) return true;
    if (el.parentElement?.closest(BLOCK_SELECTOR)) return false;
    // 博客正文常把文本、换行和独立段落混排。ownText 会排除子段落，避免重复。
    if (el.closest(BLOG_BODY) && el.closest('article') &&
        [...el.childNodes].some(n => n.nodeType === Node.TEXT_NODE && /\p{L}/u.test(n.nodeValue))) return true;
    if (el.children.length > 40) return false;
    if (defaultArticle()) return !el.querySelector(BLOCK_SELECTOR);
    if (el.querySelector(BLOCK_SELECTOR + ',' + REGION_SELECTOR)) return false;
    if (!el.closest(FRAME_SELECTOR) || !el.querySelector('a[href]') || el.matches(SECTION_SUMMARY)) return true;
    return [...el.childNodes].some(node => node.nodeType === Node.TEXT_NODE && /\p{L}/u.test(node.nodeValue));
  }

  function paragraphAt(target) {
    const block = target.closest(BLOCK_SELECTOR);
    if (block) return block;
    const el = target.closest(FULL_SELECTOR);
    if (el?.tagName !== 'A') return el;
    const div = el.parentElement?.closest('div,' + REGION_SELECTOR);
    // 模块简介和操作链接分开翻译，切到全页后复用原有简介。
    return div?.tagName === 'DIV' && isParagraphDiv(div) && !div.matches(SECTION_SUMMARY) ? div : el;
  }

  // 扫描、页面更新和发送前共用同一套过滤规则。
  function candidateText(el, picking, codes = []) {
    if (!el?.isConnected || !isReadingText(el)) return '';
    if (!picking && (!isInContentRoot(el) || (state.paragraph && el !== state.region))) return '';
    const extended = picking || !defaultArticle();
    if (!extended && !matchesArticle(el)) return '';
    if (!isVisible(el, !picking, picking)) return '';
    if (el.tagName === 'DIV') {
      if (!isParagraphDiv(el)) return '';
    } else if (!el.matches(BLOCK_SELECTOR)) {
      // 用户可只选一个链接。自动扫描仍由外层段落合并行内链接。
      const selectedLink = (picking || state.region === el) && el.matches('a[href]');
      if (!extended || (!selectedLink && paragraphAt(el) !== el) || el.querySelector(FULL_SELECTOR)) return '';
    }
    const text = normalize(ownText(el, el.tagName === 'DIV', el.matches(SECTION_SUMMARY), picking, codes));
    const selected = !picking && (state.paragraph || state.els.get(el)?.point);
    if (selected && JSON.stringify([text, codes]) !== selected) return '';
    const min = !extended && el.tagName === 'DIV' && !el.matches(COMMENT_BODY) &&
      !(el.closest(BLOG_BODY) && el.closest('article') && el.querySelector('img')) ? 30 : MIN_TEXT;
    return text.length >= min && text.length <= MAX_TEXT && /\p{L}/u.test(text) ? text : '';
  }

  // 手动选择的授权只适用于当时那一段，编号相同但片段已变也必须重新确认。
  function paragraphSnapshot(el, picking) {
    const codes = [];
    const text = candidateText(el, picking, codes);
    return text && JSON.stringify([text, codes]);
  }

  /* 翻译范围 */

  function isInContentRoot(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    const root = state.contentRoot;
    return !!root && (root === node || root.contains(node));
  }

  function hasContentRoot(records) {
    const root = state.contentRoot;
    if (!root?.isConnected) return false;
    if (!defaultArticle()) return true;
    if (state.hero && (state.hero.parentElement !== root || !state.hero.matches(HERO))) return false;
    // 路由切换可能只是隐藏旧主栏。仅在主栏外部结构改变且有可见替代时重选。
    const selector = 'main,[role="main"]';
    const panel = records && root.closest(selector);
    if (panel && records.some(r => (r.target === panel && r.type === 'attributes') ||
        (!panel.contains(r.target) && document.body?.contains(r.target) && r.type !== 'characterData')) &&
        styleFor(panel).display !== 'contents' && !isVisible(panel)) {
      return ![...document.querySelectorAll(selector)].some(el => el !== panel && isVisible(el));
    }
    return true;
  }

  function refreshContentRoot() {
    if (hasContentRoot()) return state.contentRoot;
    state.contentRoot = resolveContentRoot();
    return state.contentRoot;
  }

  /* 译文渲染 */

  function makeId() {
    state.seq += 1;
    return 'bk' + Date.now().toString(36) + state.seq.toString(36);
  }

  const CACHE_LIMIT = 500;
  const originalNodes = new WeakMap();

  // 悬停时查找最新译文，避免页面重绘后重复绑定或引用旧节点。
  const recByEl = new WeakMap();
  const hoverBound = new WeakSet();

  function bindHover(el) {
    if (hoverBound.has(el)) return;
    hoverBound.add(el);
    el.addEventListener(
      'mouseenter',
      () => {
        const rec = recByEl.get(el);
        if (state.mode === 'hover' && rec) rec.wrapper.classList.add('byok-hover-open');
      },
      { passive: true }
    );
    el.addEventListener(
      'mouseleave',
      () => {
        const rec = recByEl.get(el);
        if (rec) rec.wrapper.classList.remove('byok-hover-open');
      },
      { passive: true }
    );
  }

  function cacheSet(key, text) {
    state.cache.delete(key);
    state.cache.set(key, text);
    while (state.cache.size > CACHE_LIMIT) {
      const oldest = state.cache.keys().next().value;
      state.cache.delete(oldest);
    }
  }

  function createRecord(el) {
    const id = makeId();
    el.setAttribute('data-byok-id', id);

    // span 可嵌入段落，也可用 CSS 排成单独一行。
    const wrapper = document.createElement('span');
    wrapper.className = 'byok-tr-wrapper';
    wrapper.setAttribute('data-byok-for', id);
    wrapper.setAttribute('lang', state.targetLang);
    wrapper.dir = 'auto';

    const inCell = el.tagName === 'TD' || el.tagName === 'TH';
    const inItem = el.tagName === 'LI';
    if (inCell) wrapper.classList.add('byok-in-cell');
    if (inItem) wrapper.classList.add('byok-in-item');
    if (el.tagName === 'A') wrapper.classList.add('byok-in-link');
    if (el.matches('h1,p') && el.closest(HERO)) wrapper.classList.add('byok-tr-intro');
    // 绝对定位的卡片不能随内容增高。只让其中的文字层可滚动，保持外部动画布局。
    if (el.matches('h1,h2,h3,p') && el.parentElement?.matches('div')) {
      const panel = el.parentElement.parentElement;
      const style = panel && styleFor(panel);
      if (style?.position === 'absolute' && (style.overflowY === 'hidden' || panel.querySelector('.byok-tr-overlay')) &&
          style.display === 'flex' && style.flexDirection === 'column' &&
          styleFor(el.parentElement).display === 'flex' && styleFor(el.parentElement).flexDirection === 'column') {
        wrapper.classList.add('byok-tr-overlay');
      }
    }

    const rec = { id, el, wrapper, text: '', key: '', source: '', original: null };
    recByEl.set(el, rec);
    bindHover(el);
    wrapper.addEventListener(
      'mouseenter',
      () => {
        if (state.mode === 'hover') wrapper.classList.add('byok-hover-open');
      },
      { passive: true }
    );
    wrapper.addEventListener(
      'mouseleave',
      () => wrapper.classList.remove('byok-hover-open'),
      { passive: true }
    );

    state.wraps.set(id, rec);
    return rec;
  }

  function revealOriginal(rec) {
    const span = rec.original;
    if (!span) return;
    originalNodes.delete(span);
    // 恢复真实节点，保留网页对原文的更新。
    if (span.parentNode) span.replaceWith(...span.childNodes);
    rec.original = null;
  }

  // 仅隐藏单个纯文本节点。复杂结构保留双语，避免遮住控件或漏译内容。
  function syncOriginal(rec, host) {
    if (state.mode !== 'translation' || host.tagName === 'A') {
      revealOriginal(rec);
      return;
    }
    // 有的首屏标题用一个无属性的 span 包住纯文本。
    if (host.tagName === 'H1' && host.childNodes.length === 1 && host.firstChild.matches?.('span') &&
        !host.firstChild.attributes.length && rec.wrapper.classList.contains('byok-tr-intro')) host = host.firstChild;
    if (rec.original) {
      const span = rec.original;
      const text = originalNodes.get(span);
      if (span.parentElement === host && span.childNodes.length === 1 && span.firstChild === text &&
          [...host.childNodes].every(n => n === span || n === rec.wrapper ||
            (n.nodeType === Node.TEXT_NODE && !n.nodeValue.trim()))) return;
      revealOriginal(rec);
    }
    const parts = [...host.childNodes].filter(node => node !== rec.wrapper &&
      (node.nodeType === Node.ELEMENT_NODE || (node.nodeType === Node.TEXT_NODE && node.nodeValue.trim())));
    const text = parts[0];
    if (parts.length !== 1 || text.nodeType !== Node.TEXT_NODE || normalize(ownText(host)) !== rec.source) return;
    const span = document.createElement('span');
    span.className = 'byok-tr-source';
    originalNodes.set(span, text);
    text.before(span);
    span.appendChild(text);
    rec.original = span;
  }

  function listItemHost(el, source) {
    for (const child of el.children) {
      if (child.matches('div,section,article') && !isHiddenNode(child) && normalize(ownText(child)) === source) return child;
    }
    return el;
  }

  function needsInlineHost(el) {
    if (el.matches(COMMENT_BODY)) return true;
    if (el.matches('a,li,td,th,summary,figcaption,dt,dd,' + FRAME_SELECTOR)) return true;
    const parent = el.parentElement && styleFor(el.parentElement);
    const display = parent?.display;
    if (display === 'block' && el.matches('h1,p') && el.closest(HERO)) return false;
    // 纵向排列的限行标题和摘要会裁掉内部译文。将译文放在同一链接内的下一行。
    if ((display === 'block' || (display?.includes('flex') && parent.flexDirection === 'column')) &&
        el.matches(PREVIEW_TEXT) && el.closest('article') && parseInt(styleFor(el).webkitLineClamp, 10) > 0) return false;
    if (state.mode === 'translation') return true;
    return display && (display.includes('grid') || display.includes('flex'));
  }

  function attach(rec, inside = needsInlineHost(rec.el)) {
    const { el, wrapper } = rec;
    if (!el.isConnected || !el.parentElement) return;
    // 结构化元素内嵌译文，避免新增布局项。原文移动时同步更新译文位置。
    if (inside) {
      const host = el.matches('li,td,th') ? listItemHost(el, rec.source) : el;
      const nested = host === el && el.tagName === 'LI' ? el.querySelector(':scope > :is(ul,ol)')
        : el.matches(COMMENT_BODY) ? el.querySelector(':scope > p') : null;
      if (wrapper.parentNode !== host || wrapper.nextSibling !== nested) host.insertBefore(wrapper, nested);
      syncOriginal(rec, host);
    } else {
      syncOriginal(rec, el);
      if (el.nextSibling !== wrapper) el.after(wrapper);
    }
  }

  function render(el, text, key) {
    if (!el.isConnected || !text) return;
    const codes = [];
    const source = candidateText(el, undefined, codes);
    if (!source || planParagraph(el, source).key !== key) {
      // 如果页面在请求期间改了原文，丢弃旧译文并重新排队。
      enqueue(el);
      return;
    }

    const restored = restoreCode(text, codes);
    if (restored == null) return;
    const rec = recByEl.get(el) || createRecord(el);
    rec.text = text;
    rec.key = key;
    rec.source = source;
    if (rec.wrapper.textContent !== restored) rec.wrapper.textContent = restored;
    if (state.mode === 'hover' && el.matches(':hover')) rec.wrapper.classList.add('byok-hover-open');
    attach(rec);
    updateChip();
  }

  // 连续切换时沿用同一段。滚动后重新找视口上部的原文或译文。
  let readingPosition = null;
  function readingParagraph() {
    if (readingPosition) {
      const rec = state.wraps.get(readingPosition.id);
      if (rec?.el.isConnected && Math.abs(rec.el.getBoundingClientRect().top - readingPosition.top) < 1) return rec;
    }
    for (const y of [0.25, 0.35, 0.5, 0.15]) {
      const node = document.elementFromPoint(innerWidth / 2, innerHeight * y)
        ?.closest('[data-byok-id],.byok-tr-wrapper');
      if (!node) continue;
      const rec = recByEl.get(node) || state.wraps.get(node.dataset.byokFor);
      if (rec?.el.isConnected && (node === rec.el || node === rec.wrapper)) return rec;
    }
  }

  function rememberPosition() {
    if (!state.wraps.size) return;
    const rec = readingParagraph();
    if (!rec) return;
    const { el, id } = rec;
    const top = el.getBoundingClientRect().top;
    let area = document.scrollingElement;
    for (let parent = el; parent && parent !== area; parent = parent.parentElement) {
      const style = styleFor(parent);
      if (style.position === 'fixed' || style.position === 'sticky') return;
      if (parent !== el && /^(auto|scroll)$/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight) {
        area = parent;
        break;
      }
    }
    if (!area?.scrollTop) return;
    return () => {
      // 浏览器可能已经做过滚动锚定，只补偿剩余的偏移。
      const delta = el.getBoundingClientRect().top - top;
      if (Math.abs(delta) >= 1) area.scrollBy({ top: delta, behavior: 'instant' });
      readingPosition = { id, top };
    };
  }

  function applyMode(mode) {
    if (mode !== 'bilingual' && mode !== 'translation' && mode !== 'hover') return;
    const restorePosition = rememberPosition();
    state.mode = mode;
    document.documentElement.setAttribute('data-byok-mode', mode);
    // 批量读取父容器的布局，再移动译文，避免长文逐段触发布局计算。
    const placements = Array.from(state.wraps.values(), rec => [rec, needsInlineHost(rec.el)]);
    for (const [rec, inside] of placements) {
      if (mode !== 'hover') rec.wrapper.classList.remove('byok-hover-open');
      attach(rec, inside);
    }
    restorePosition?.();
    updateChip();
  }

  function applyStyle({ translationStyle, translationScale }) {
    const restorePosition = rememberPosition();
    if (['line', 'plain', 'underline', 'highlight'].includes(translationStyle)) state.translationStyle = translationStyle;
    if ([85, 100, 115, 130].includes(translationScale)) state.translationScale = translationScale;
    const html = document.documentElement;
    html.dataset.byokStyle = state.translationStyle;
    html.dataset.byokScale = state.translationScale;
    restorePosition?.();
  }

  /* 进度条与提示 */

  let chip = null;
  let chipTimer = 0;

  function ensureChip() {
    if (chip && chip.isConnected) return chip;
    chip = document.createElement('div');
    chip.id = 'byok-chip';
    chip.className = 'byok-chip';
    document.documentElement.appendChild(chip);
    return chip;
  }

  function updateChip() {
    publishBallState();
    if (!state.active) {
      if (chip) chip.remove();
      return;
    }
    const el = ensureChip();
    const pending = state.pending.size + state.inflight.size;
    const total = state.wraps.size;
    const skipped = state.stats.skipped;
    const counts = [`已译 ${total} 段`];
    if (skipped) counts.push(`跳过同语种 ${skipped} 段`);
    if (state.stats.failed) counts.push(`失败 ${state.stats.failed} 段`);
    if (pending) counts.push('翻译中');
    const empty = !pending && !total && !skipped && !state.stats.failed && !state.stats.done && !state.stats.lastError;
    if (state.regionMissing) {
      el.textContent = 'BYOK翻译 · 区域已变化，请重新选取。';
    } else if (empty && state.scope === 'point') {
      el.textContent = '按住 Shift，将鼠标停在要翻译的段落上';
    } else if (empty && state.scope === 'main' && state.contentRoot) {
      el.textContent = state.region ? 'BYOK翻译 · 所选区域没有可翻译的文字。' : 'BYOK翻译 · 附近未找到正文，可试试「选区域」。';
    } else {
      el.textContent = 'BYOK翻译 · ' + counts.join(' · ');
    }
    el.classList.toggle('busy', pending > 0);
    el.classList.remove('fade');
    clearTimeout(chipTimer);
    if (pending === 0) {
      chipTimer = setTimeout(() => {
        if (chip) chip.classList.add('fade');
      }, 2600);
    }
  }

  function removeChip() {
    if (chip) chip.remove();
    chip = null;
    clearTimeout(chipTimer);
  }

  let banner = null;
  let bannerAction = null;
  let bannerActionLabel = '';
  let bannerClose = null;

  function defaultBannerAction() {
    chrome.runtime.sendMessage({ type: 'byok:open-options' });
  }

  function showBanner(text, actionLabel = '打开设置', action = defaultBannerAction, onClose = null) {
    if (!text) return;
    if (!banner || !banner.isConnected) {
      banner = document.createElement('div');
      banner.id = 'byok-banner';
      banner.className = 'byok-banner';

      const msg = document.createElement('span');
      msg.className = 'byok-banner-text';
      banner.appendChild(msg);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'byok-banner-btn';
      banner.appendChild(btn);

      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'byok-banner-close';
      close.textContent = '×';
      banner.appendChild(close);

      document.documentElement.appendChild(banner);
    }

    bannerAction = action;
    bannerActionLabel = actionLabel || '';
    bannerClose = typeof onClose === 'function' ? onClose : null;
    banner.querySelector('.byok-banner-text').textContent = text;
    const btn = banner.querySelector('.byok-banner-btn');
    btn.hidden = !bannerActionLabel;
    btn.textContent = bannerActionLabel;
    btn.onclick = (event) => {
      if (event.isTrusted && typeof bannerAction === 'function') bannerAction();
    };
    banner.querySelector('.byok-banner-close').onclick = (event) => {
      if (!event.isTrusted) return;
      const onClose = bannerClose;
      hideBanner();
      if (onClose) onClose();
    };
  }

  function hideBanner() {
    if (banner) banner.remove();
    banner = null;
    bannerAction = null;
    bannerActionLabel = '';
    bannerClose = null;
  }

  /* 悬浮球状态 */
  function publishBallState() {
    const busy = !!state.active && state.pending.size + state.inflight.size > 0;
    document.documentElement.setAttribute(
      'data-byok-state',
      JSON.stringify({ active: !!state.active, busy, done: state.stats.done })
    );
  }

  /* 翻译管线 */

  function enqueue(el, text = candidateText(el), pointed = false) {
    if (!state.active || state.blocked || recByEl.has(el)) return;
    const prev = state.els.get(el);
    const plan = text && planParagraph(el, text);
    if (prev && prev.text === text && prev.key === plan.key) return;
    if (prev) dropQueued(el, prev);
    // 页面换了文字，必须等用户再次指向，不能自动补发新内容。
    if (state.scope === 'point' && !pointed) return;
    if (!text) return;

    const { key, sourceLang } = plan;
    if (state.scope === 'point') plan.point = paragraphSnapshot(el);
    state.els.set(el, plan);
    if (plan.skipped) {
      state.stats.skipped += 1;
      scheduleFlush();
      return;
    }
    const cached = state.cache.get(key);
    if (cached) {
      render(el, cached, key);
      return;
    }

    let entry = state.pending.get(key) || state.running.get(key);
    if (!entry) {
      entry = { key, text, sourceLang, els: new Set(), retried: false };
      state.pending.set(key, entry);
      scheduleFlush();
    }
    entry.els.add(el);
  }

  function scheduleFlush() {
    if (state.flushTimer) return;
    state.flushTimer = setTimeout(() => {
      state.flushTimer = 0;
      flush();
    }, 80);
  }

  function takeGroup() {
    const group = [];
    let chars = 0;
    const now = Date.now();
    for (const [key, entry] of state.pending) {
      if (entry.retryAt && entry.retryAt > now) continue;
      if (group.length >= 20) break;
      if (group.length && entry.sourceLang !== group[0].sourceLang) continue;
      if (group.length && chars + entry.text.length > state.maxChars) break;
      // 发送前复查排队期间隐藏、移动或变为可编辑的节点。
      for (const el of entry.els) {
        const text = candidateText(el);
        if (state.els.get(el)?.key !== key || text !== entry.text || planParagraph(el, text).key !== key) {
          entry.els.delete(el);
          enqueue(el, text);
        }
      }
      state.pending.delete(key);
      if (!entry.els.size) continue;
      // 实际请求由后台统一计费。没有后台用量时才按待发文本估算。
      if (!state.serverUsage && !state.memory && !state.hasGlossary && state.provider !== 'local' &&
          state.stats.chars + chars + entry.text.length > state.budget) {
        state.blocked = true;
        state.pending.clear();
        showBanner(`本页剩余额度不足，翻译已停止。上限为 ${state.budget} 个字符。`);
        break;
      }
      state.running.set(key, entry);
      group.push(entry);
      chars += entry.text.length;
    }
    return group;
  }

  function flush() {
    if (!state.active || state.picking || state.regionMissing || state.refreshing) return;
    while (state.inflight.size < state.concurrency && state.pending.size) {
      const group = takeGroup();
      if (!group.length) break;
      sendGroup(group);
    }
    updateChip();
  }

  /* 本地翻译（Chrome 内置） */

  function localError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function translatorLang(code) {
    const tag = String(code || '').toLowerCase();
    if (/^zh-(tw|hk|mo|hant)\b/.test(tag)) return 'zh-Hant';
    if (/^zh/.test(tag)) return 'zh';
    return tag.split('-')[0] || 'en';
  }

  const LATIN_LANGS = new Set([
    'cs', 'da', 'de', 'en', 'es', 'fi', 'fr', 'hr', 'hu', 'id', 'it', 'lt',
    'nl', 'no', 'pl', 'pt', 'ro', 'sk', 'sl', 'sv', 'tr', 'vi'
  ]);
  const OTHER_SCRIPTS = [
    [/\p{Script=Cyrillic}/u, 'ru', ['uk', 'bg']],
    [/\p{Script=Arabic}/u, 'ar'], [/\p{Script=Devanagari}/u, 'hi', ['mr']],
    [/\p{Script=Thai}/u, 'th'], [/\p{Script=Hebrew}/u, 'he'],
    [/\p{Script=Greek}/u, 'el'], [/\p{Script=Bengali}/u, 'bn'],
    [/\p{Script=Kannada}/u, 'kn'], [/\p{Script=Tamil}/u, 'ta'], [/\p{Script=Telugu}/u, 'te']
  ];

  // 先看本段文字，再参考最近的语言标记。页面标为中文时，纯英文段落仍按英文处理。
  function planParagraph(el, text) {
    const target = translatorLang(state.targetLang);
    const local = state.provider === 'local';
    const tag = el.closest('[lang]')?.getAttribute('lang')?.trim();
    const hint = tag ? translatorLang(tag) : '';
    const languages = [];
    const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text);
    const hangul = /\p{Script=Hangul}/u.test(text);
    if (kana) languages.push('ja');
    if (hangul) languages.push('ko');
    if (!kana && !hangul && /\p{Script=Han}/u.test(text)) {
      languages.push(['ja', 'ko', 'zh-Hant'].includes(hint) ? hint : 'zh');
    }
    if (/\p{Script=Latin}/u.test(text)) languages.push(LATIN_LANGS.has(hint) ? hint : 'en');
    for (const [script, lang, variants] of OTHER_SCRIPTS) {
      if (script.test(text)) languages.push(variants?.includes(hint) ? hint : lang);
    }

    // 混排时优先翻译和目标不同的部分。拉丁字母不足以单独判定英语。
    const source = languages.find(lang => lang !== target) || languages[0] || hint || 'en';
    const same = source === target;
    const confident = languages.length === 1 && (!LATIN_LANGS.has(source) || source === hint);
    const skipped = same && (local || (state.settings.skipTargetLanguage !== false && confident));
    const sourceLang = local || state.memory ? source : '';
    const key = skipped ? '' : sourceLang + '|' + state.targetLang + '|' + text;
    return { text, key, skipped, sourceLang };
  }

  function createLocalTranslator(sourceLanguage, targetLanguage, onClose) {
    const generation = state.generation;
    return Translator.create({
      sourceLanguage,
      targetLanguage,
      monitor(m) {
        m.addEventListener('downloadprogress', (event) => {
          if (!state.active || state.generation !== generation) return;
          const pct = Math.round((Number(event.loaded) || 0) * 100);
          showBanner(`正在下载本地翻译模型… ${pct}%`, '', null, onClose);
        });
      }
    });
  }

  async function createLocalTranslatorSafe(sourceLanguage, targetLanguage, onClose) {
    let timer = 0;
    try {
      return await Promise.race([
        createLocalTranslator(sourceLanguage, targetLanguage, onClose),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(localError('LOCAL_TIMEOUT', '本地模型下载超时，请重试')),
            180000
          );
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function waitForLocalActivation(sourceLanguage, targetLanguage) {
    return new Promise((resolve, reject) => {
      const generation = state.generation;
      const cancel = () => reject(localError('LOCAL_CANCELLED', '本地翻译未启用'));
      showBanner(
        '首次使用需下载语言模型。',
        '启用本地翻译',
        async () => {
          try {
            hideBanner();
            showBanner('正在下载本地翻译模型…', '', null, cancel);
            const translator = await createLocalTranslatorSafe(sourceLanguage, targetLanguage, cancel);
            if (generation !== state.generation) {
              translator.destroy();
              return;
            }
            hideBanner();
            resolve(translator);
          } catch (error) {
            reject(error);
          }
        },
        cancel
      );
    });
  }

  async function ensureLocalTranslator(sourceLanguage, targetLanguage) {
    const generation = state.generation;
    const pair = sourceLanguage + '>' + targetLanguage;
    const cached = state.translators.get(pair);
    if (cached) return cached;
    try {
      const availability = await Translator.availability({ sourceLanguage, targetLanguage });
      if (generation !== state.generation) throw localError('LOCAL_CANCELLED', '本地翻译已停止');
      if (availability === 'unavailable') {
        throw localError('LOCAL_UNAVAILABLE', '本地翻译不支持这组语言，请更换语言或引擎');
      }

      let translator;
      try {
        translator = await createLocalTranslatorSafe(sourceLanguage, targetLanguage);
      } catch (error) {
        if (generation !== state.generation) throw localError('LOCAL_CANCELLED', '本地翻译已停止');
        if (error.name === 'NotAllowedError') {
          translator = await waitForLocalActivation(sourceLanguage, targetLanguage);
        } else if (error.name === 'NotSupportedError') {
          throw localError('LOCAL_UNAVAILABLE', '本地模型不可用，请更换翻译引擎');
        } else {
          throw error;
        }
      }

      if (!state.active || generation !== state.generation) {
        translator.destroy();
        throw localError('LOCAL_CANCELLED', '本地翻译已停止');
      }
      // 限制长页面驻留的模型数量。切换语言或还原时会全部释放。
      if (state.translators.size >= 3) {
        const [oldest, unused] = state.translators.entries().next().value;
        state.translators.delete(oldest);
        unused.destroy();
      }
      state.translators.set(pair, translator);
      hideBanner();
      return translator;
    } catch (error) {
      if (error.code) throw error;
      throw localError('LOCAL_FAILED', '本地翻译启动失败：' + (error.message || error.name || '未知错误'));
    }
  }

  async function translateLongLocal(translatePart, text) {
    const out = [];
    for (let start = 0; start < text.length;) {
      const end = globalThis.byokTermChunkEnd?.(text, start, 1800) ?? start + 1800;
      out.push(await translatePart(text.slice(start, end)));
      start = end;
    }
    return out.join('');
  }

  async function localTranslate(items, source, targetLang) {
    const runToken = state.runToken;
    const out = [];
    try {
      if (state.hasGlossary) {
        const prepared = await sendMessage({ type: 'byok:prepare-local-terms', items, targetLang, runToken });
        if (state.runToken !== runToken) throw localError('LOCAL_CANCELLED', '本地翻译已停止');
        if (!prepared.ok || !Array.isArray(prepared.items) ||
            prepared.items.some(item => typeof item?.text !== 'string' || !Array.isArray(item.terms))) {
          throw localError(prepared.code || 'GLOSSARY_INVALID', prepared.error || '术语匹配失败，请刷新页面后重试');
        }
        // 完整命中直接使用本机译文，无需创建模型。
        items = [];
        for (const item of prepared.items) {
          if (item.direct != null) out.push({ id: item.id, text: item.direct });
          else items.push(item);
        }
        if (!items.length) return { ok: true, items: out };
      }
      if (!('Translator' in self)) {
        throw localError('LOCAL_UNAVAILABLE', '此浏览器不支持内置翻译，请升级 Chrome 或更换引擎');
      }

      const target = translatorLang(targetLang);
      if (!source || !LOCAL_LANGS.has(source) || !LOCAL_LANGS.has(target)) {
        throw localError('LOCAL_LANG', '本地翻译不支持这组语言，请更换语言或引擎');
      }

      const translator = await ensureLocalTranslator(source, target);
      const translatePart = async (text) => {
        const trace = state.settings?.debug ? await sendMessage({ type: 'byok:debug-session' }) : null;
        // 同一批次的后续段落和长文分片也要等选区结束。
        while (state.picking && state.runToken === runToken) {
          await new Promise(resolve => setTimeout(resolve, 80));
        }
        if (state.runToken !== runToken) throw localError('LOCAL_CANCELLED', '本地翻译已停止');
        const started = Date.now();
        const report = (result, error) => {
          if (!trace?.ok || !state.settings?.debug || state.runToken !== runToken) return;
          void sendMessage({
            type: 'byok:debug-local', debugSession: trace.id, runToken, text, sourceLang: source, targetLang: target,
            result, error, ms: Date.now() - started
          });
        };
        try {
          const result = await translator.translate(text);
          report(result);
          return result;
        } catch (error) {
          report(undefined, error.name || 'LOCAL_FAILED');
          throw error;
        }
      };
      for (const item of items) {
        let text;
        try {
          text = await translatePart(item.text);
        } catch (error) {
          if (error.name === 'QuotaExceededError') {
            text = await translateLongLocal(translatePart, item.text);
          } else {
            throw error;
          }
        }
        // 日志保留模型实际输入输出。缺失或重复标记时，仅此段保留原文。
        if (item.terms?.length) {
          text = globalThis.byokRestoreTerms?.(text, item.terms);
          if (text == null) continue;
        }
        out.push({ id: item.id, text: String(text || '').trim() });
      }

      return {
        ok: true,
        items: out,
        meta: { provider: '本地翻译（Chrome 内置）', model: 'Chrome 内置', masked: 0 }
      };
    } catch (error) {
      // 某个语言模型不可用时，保留本批已匹配的固定译文。
      if (out.length && error.code !== 'LOCAL_CANCELLED') return { ok: true, items: out };
      return {
        ok: false,
        code: error.code || 'LOCAL_FAILED',
        error: error.message || '本地翻译失败'
      };
    }
  }

  // 只把编号文本交给后台。原始片段中的长号码、凭据等不能靠编号绕过敏感检查。
  function liveEntry(entry, checkMemory = true) {
    let present = false, eligible = true;
    for (const el of entry.els) {
      const codes = [];
      const text = candidateText(el,undefined,codes);
      if (!text || text !== entry.text || state.els.get(el)?.key !== entry.key ||
          planParagraph(el,text).key !== entry.key) continue;
      present = true;
      if (!checkMemory) break;
      const original = restoreCode(text,codes);
      const matches = globalThis.byokSensitiveMatches;
      if (!original || !matches || matches(original).length || matches(original,true).length) eligible = false;
    }
    return {present,eligible};
  }

  // 后台拆包和重试时只传编号。相同原文有多个来源，至少一个仍可翻译才允许发送。
  function verifySegments(msg) {
    if (!state.active || !currentPage() || state.runToken !== msg.runToken ||
        state.regionMissing || !matchesRegion() || !Array.isArray(msg.segmentIds)) return {ok:false};
    const ids = new Set(msg.segmentIds);
    const approvedIds = [];
    for (const entry of state.running.values()) {
      if (entry.obsolete || !ids.has(entry.requestId)) continue;
      if (liveEntry(entry, false).present) {
        approvedIds.push(entry.requestId);
        continue;
      }
      entry.obsolete = true;
      state.running.delete(entry.key);
      for (const el of entry.els) {
        const prev = state.els.get(el);
        if (prev?.key !== entry.key) continue;
        dropQueued(el, prev);
        enqueue(el);
      }
    }
    return {ok:true, approvedIds};
  }

  async function translateGroup(entries,items,runToken) {
    const {targetLang,termsRevision,memory} = state;
    const sourceLang = entries[0].sourceLang;
    const scope = {runToken,targetLang,sourceLang,termsRevision};
    let pending = items;
    const current = () => state.active && state.runToken === runToken;
    if (memory) {
      const candidates = items.filter((_,i)=>liveEntry(entries[i]).eligible);
      const result = candidates.length && await sendMessage({
        type:'byok:memory-read',...scope,texts:candidates.map(item=>item.text)
      });
      while (current() && (state.picking || state.refreshing)) {
        await new Promise(resolve=>setTimeout(resolve,80));
      }
      if (!current()) return {ok:false,code:'CANCELLED'};
      if (result && !result.ok && ['RUN_EXPIRED','CANCELLED','PRIVACY_CHANGED','FORBIDDEN'].includes(result.code)) return result;
      const hits = new Map(candidates.map((item,i)=>[item.id,result?.hits?.[i]]));
      pending = items.filter((item,i)=>{
        const entry = entries[i];
        if (entry.obsolete) return false;
        const {present,eligible} = liveEntry(entry);
        if (!present) {
          entry.obsolete = true;
          return false;
        }
        const text = hits.get(item.id);
        if (eligible && state.termsRevision === termsRevision && text) {
          // 命中立即显示，不能等同批的网络请求返回后再展示可能已清除的记忆。
          entry.delivered = true;
          state.running.delete(entry.key);
          cacheSet(entry.key,text);
          entry.els.forEach(el=>render(el,text,entry.key));
          state.stats.memoryHits++;
          state.stats.done++;
          return false;
        }
        return true;
      });
    }
    state.stats.chars += pending.reduce((n,item)=>n+item.text.length,0);
    if (!pending.length) return {ok:true,items:[]};
    const response = state.provider === 'local'
      ? await localTranslate(pending,sourceLang,targetLang)
      : await sendMessage({type:'byok:translate',items:pending,targetLang,runToken});
    if (!memory || !current()) return response;
    if (response.ok && !response.meta?.incomplete && termsRevision === state.termsRevision) {
      const values = new Map((response.items || []).map(item=>[item.id,item.text]));
      const save = pending.filter(item=>{
        const entry = entries[items.indexOf(item)];
        if (entry.obsolete || !values.get(item.id)) return false;
        const {present,eligible} = liveEntry(entry);
        return present && eligible;
      });
      if (save.length) await sendMessage({type:'byok:memory-write',...scope,
        texts:save.map(item=>item.text),translations:save.map(item=>values.get(item.id))});
    }
    return response;
  }

  async function sendGroup(entries) {
    const seq = ++state.seq;
    const token = state.runToken;
    const items = entries.map((entry, index) => ({ id: 'q' + seq + '_' + index, text: entry.text }));
    entries.forEach((entry, i) => { entry.requestId = items[i].id; });

    const task = translateGroup(entries,items,token);
    state.inflight.set(seq, task);
    updateChip();

    let res;
    try {
      res = await task;
    } finally {
      state.inflight.delete(seq);
      for (const entry of entries) {
        if (state.running.get(entry.key) === entry) state.running.delete(entry.key);
      }
    }

    // 忽略已取消或被替换的请求。
    if (token !== state.runToken || !state.active) {
      updateChip();
      return;
    }

    const byId = new Map((res?.items || []).map((item) => [item.id, item.text]));
    const missing = [];
    entries.forEach((entry, index) => {
      if (entry.obsolete || entry.delivered) return;
      const text = byId.get(items[index].id);
      // 缓存只接受全部编号各出现一次的译文。真实片段到回填时才从当前节点读取。
      if (!text || restoreCode(text, entry.text.match(/⟦\d+⟧/g) || []) == null) {
        missing.push(entry);
        if (!res?.ok) return;
        markFailed(entry);
        return;
      }
      cacheSet(entry.key, text);
      entry.els.forEach((el) => render(el, text, entry.key));
    });

    const completed = entries.filter(entry => !entry.obsolete && !entry.delivered).length - missing.length;
    state.stats.done += completed;
    state.stats.localSegments += state.provider === 'local' ? completed : res?.directCount || 0;
    if (!res?.ok && missing.length) {
      handleFailure(missing, res || {}, token);
      updateChip();
      flush();
      return;
    }
    if (res?.meta) {
      state.providerLabel = res.meta.provider || state.providerLabel;
      state.model = res.meta.model || state.model;
      state.stats.masked += res.meta.masked || 0;
    }
    if (!state.blocked) hideBanner();
    updateChip();
    flush();
  }

  function markFailed(entry) {
    for (const el of entry.els) {
      const plan = state.els.get(el);
      if (plan?.key !== entry.key || plan.failed || candidateText(el) !== entry.text) continue;
      plan.failed = true;
      state.stats.failed += 1;
      el.setAttribute('data-byok-error', '1');
    }
  }

  function handleFailure(entries, res, token) {
    if (token !== state.runToken || !state.active) return;
    const code = res.code || 'ERROR';
    if (code === 'LOCAL_CANCELLED') {
      stop();
      return;
    }
    if (state.blocked) return;
    const message = res.error || '翻译失败';
    state.stats.lastError = message;

    // 语言或术语不受支持时保留原文，其他批次可继续。不要重发未处理的原文。
    if (String(code).startsWith('GLOSSARY_') ||
        (state.provider === 'local' && (code === 'LOCAL_LANG' || code === 'LOCAL_UNAVAILABLE'))) {
      entries.forEach(markFailed);
      showBanner(message);
      return;
    }

    const blocking = [
      'MISSING_KEY', 'NEED_ORIGIN', 'BAD_BASE_URL', 'BAD_MODEL', 'FORBIDDEN',
      'HTTP_400', 'HTTP_401', 'HTTP_403', 'HTTP_404', 'HTTP_413',
      'LOCAL_FAILED', 'LOCAL_TIMEOUT',
      'RUN_EXPIRED', 'PRIVACY_CHANGED', 'PAGE_BUDGET', 'BUDGET_EXCEEDED', 'CANCELLED',
      'TENCENT_OPT_IN', 'MASK_FAILED', 'MASK_INCOMPLETE'
    ];
    if (blocking.includes(code)) {
      state.blocked = true;
      state.pending.clear();
      state.stats.failed += entries.reduce((sum, entry) => sum + entry.els.size, 0);
      showBanner(message + (code === 'RUN_EXPIRED' ? '（已停止）' : '（已停止重试）'));
      updateChip();
      return;
    }

    // 临时错误只重试一次，随机延迟可错开并发请求。
    let requeued = 0;
    const delay = 1200 + Math.round(Math.random() * 600);
    const retryAt = Date.now() + delay;
    for (const entry of entries) {
      if (!entry.retried && entry.els.size) {
        entry.retried = true;
        entry.retryAt = retryAt;
        state.pending.set(entry.key, entry);
        requeued += 1;
      } else {
        markFailed(entry);
      }
    }
    if (requeued) {
      showBanner(message + '（稍后重试）');
      setTimeout(() => {
        if (token !== state.runToken || !state.active) return;
        if (!state.blocked && !state.pending.size) hideBanner();
        flush();
      }, delay + 30);
    } else {
      showBanner(message);
    }
  }

  /* 按段翻译 */

  // 只有已经注入脚本的页面才知道右键落点。首次使用时由用户在网页上点选。
  let menuTarget = null;
  window.addEventListener('contextmenu', event => {
    if (event.isTrusted) menuTarget = { ref: new WeakRef(event.target), at: performance.now(), url: location.href };
  }, true);

  function contextTarget() {
    if (!menuTarget || performance.now() - menuTarget.at > 90000 || menuTarget.url !== location.href) return null;
    const target = menuTarget.ref.deref();
    menuTarget = null;
    return target instanceof Element && target.isConnected ? target : null;
  }

  /* 精译只从当前轮次登记的原文和译文读取，不能用网页伪造的标记定位。 */
  function paragraphRecord(wrapper) {
    if (!state.active || state.picking || !state.runToken || !wrapper?.isConnected || !matchesRegion()) return null;
    const rec = state.wraps.get(wrapper.dataset?.byokFor);
    if (rec?.wrapper !== wrapper || recByEl.get(rec.el) !== rec ||
        !(rec.el.contains(wrapper) || rec.el.nextSibling === wrapper)) return null;
    const codes = [];
    const text = candidateText(rec.el, undefined, codes);
    if (!text || text !== rec.source || planParagraph(rec.el,text).key !== rec.key) return null;
    const translation = restoreCode(rec.text,codes);
    const original = restoreCode(text,codes);
    if (!original || !translation || translation !== wrapper.textContent) return null;
    return {rec,codes,text,translation,original};
  }

  function paragraphSource(wrapper) {
    const value = paragraphRecord(wrapper);
    if (!value || value.text.length > 5000 || value.original.length > 5000) return null;
    const {text,original,translation,rec} = value;
    return {text,original,translation,runToken:state.runToken,targetLang:state.targetLang,
      signature:JSON.stringify([location.href,state.runToken,rec.id,original,translation])};
  }

  function paragraphContext(wrapper) {
    const source = paragraphRecord(wrapper)?.rec.el;
    const paragraphs = 'p,li,dd,dt,blockquote,div';
    const empty = {text:'',codes:[]};
    function sameSection(el) {
      return el?.matches(paragraphs) && !el.closest('[role="heading"]') &&
        !el.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"],form,' + EDITABLE);
    }
    function neighbor(direction) {
      if (!sameSection(source)) return empty;
      let el = source[direction];
      // 只越过扩展自己插在两段之间的译文。标题、表单、隐藏或排除的节点都是边界。
      if (el && state.wraps.get(el.dataset.byokFor)?.wrapper === el) el = el[direction];
      if (!sameSection(el)) return empty;
      const codes = [];
      const text = candidateText(el,undefined,codes);
      return text && text.length <= 600 ? {text,codes} : empty;
    }
    let before = neighbor('previousElementSibling');
    let after = neighbor('nextElementSibling');
    // 只取完整段落，避免在邮箱、术语或编号中间截断。
    if (before.text.length + after.text.length > 600) {
      if (before.text.length <= after.text.length) after = empty;
      else before = empty;
    }
    // 仅供本机比对。例如 3% 变成 5% 时，外发编号仍然相同。
    return {before:before.text,after:after.text,signature:JSON.stringify([before.codes,after.codes])};
  }

  function openParagraph(target) {
    if (!(target instanceof Element)) return false;
    let wrapper = target.closest('.byok-tr-wrapper');
    if (!wrapper) {
      if (!isVisible(target)) return false;
      wrapper = recByEl.get(target.closest('[data-byok-id]'))?.wrapper;
    }
    return !!(paragraphSource(wrapper) && globalThis.byokOpenParagraph?.(wrapper));
  }

  window.addEventListener('click', event => {
    if (!event.isTrusted || !event.altKey || event.button !== 0) return;
    const wrapper = event.target.closest?.('.byok-tr-wrapper');
    if (!wrapper || state.wraps.get(wrapper.dataset.byokFor)?.wrapper !== wrapper) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!openParagraph(wrapper)) showBanner('段落已变化或超过 5000 字符，请重新选择。','知道了',hideBanner);
  },true);

  globalThis.byokParagraphSource = paragraphSource;
  globalThis.byokParagraphContext = paragraphContext;
  globalThis.byokRestoreParagraph = (wrapper,result) => {
    const value = paragraphRecord(wrapper);
    return value ? restoreCode(result,value.codes) : null;
  };

  globalThis.byokCanRefreshTerms = () => !!(state.active && state.runToken && !state.blocked && !state.picking);
  globalThis.byokRefreshTerms = async () => {
    if (!globalThis.byokCanRefreshTerms() || state.refreshing) {
      return {ok:false,error:'请先开始网页翻译，或等待当前更新完成。'};
    }
    const runToken = state.runToken;
    state.refreshing = true;
    try {
      // 只向扩展后台传本轮的编号原文。页面脚本无需读取整本词表。
      // 虚拟列表可能已移走节点，旧请求仍在途中。它的结果也不能写进新词表的缓存。
      const sources = new Map();
      for (const {key,text} of state.els.values()) if (key) sources.set(key,text);
      for (const {key,text} of state.running.values()) sources.set(key,text);
      for (const key of state.cache.keys()) {
        if (!sources.has(key)) state.cache.delete(key);
      }
      const texts = [...new Set(sources.values())];
      const result = await sendMessage({type:'byok:refresh-terms',runToken,targetLang:state.targetLang,texts});
      if (state.runToken !== runToken) return {ok:false,error:'本页翻译已结束。'};
      if (!result.ok || !Array.isArray(result.changed)) return {ok:false,error:result.error || '无法更新术语。'};
      state.hasGlossary = result.hasGlossary;
      state.termsRevision = result.termsRevision;
      const affected = new Set(result.changed.map(i=>texts[i]));
      for (const [key,text] of sources) {
        if (!affected.has(text)) continue;
        state.cache.delete(key);
        const running = state.running.get(key);
        if (running) {
          running.obsolete = true;
          state.running.delete(key);
        }
      }
      const updates = [];
      for (const [el,plan] of state.els) {
        if (!plan.key || !affected.has(plan.text)) continue;
        if (candidateText(el) === plan.text) updates.push([el,plan]);
      }
      for (const [el,plan] of updates) {
        const rec = recByEl.get(el);
        if (rec) invalidate(rec,false);
        else dropQueued(el,plan);
        enqueue(el,plan.text,true);
      }
      return {ok:true,changed:updates.length};
    } finally {
      if (state.runToken === runToken) {
        state.refreshing = false;
        flush();
      }
    }
  };

  function retryFailed(msg) {
    const target = msg.context && contextTarget();
    // 同一个列表项可以包含多个段落。右键只认最近的原文，不能退回失败的父项。
    const paragraph = target && isVisible(target) && (state.els.has(target) ? target : paragraphAt(target));
    let retried = 0;
    if (state.active && !state.blocked && (!msg.runToken || msg.runToken === state.runToken) &&
        (!msg.expectedUrl || msg.expectedUrl === location.href)) {
      for (const [el, plan] of [...state.els]) {
        if (!plan.failed || (msg.context && el !== paragraph)) continue;
        const text = candidateText(el);
        if (plan.text !== text || plan.key !== planParagraph(el, text).key) continue;
        dropQueued(el, plan);
        enqueue(el, text, true);
        retried++;
        if (msg.context) break;
      }
    }
    if (!retried) {
      const error = '没有可重试的失败段落。';
      if (msg.context) showBanner(error, '知道了', hideBanner);
      return { ok:false, error };
    }
    if (!state.stats.failed) state.stats.lastError = '';
    updateChip();
    return { ok:true, retried };
  }

  function pauseRegion() {
    if (state.regionMissing) return;
    stop();
    // 保留「还原原文」入口，旧任务、缓存和观察器均已撤销。
    state.page = pageAddress();
    state.active = true;
    state.blocked = true;
    state.regionMissing = true;
    state.stats = { done:0, failed:0, skipped:0, chars:0, masked:0, lastError:'' };
    updateChip();
  }

  // 结构规则交给 CSS，链接指纹只在本机解析成节点。解析失败时不能忽略排除项。
  async function resolveCard(rule) {
    try {
      return await globalThis.byokCardRegions.resolve(rule);
    } catch {
      return {matches:new Set(), current:() => false};
    }
  }

  async function exclusionsFor(rules = []) {
    const css = [], cards = [];
    for (const rule of rules) {
      if (rule.startsWith('card:')) cards.push(resolveCard(rule));
      else css.push(rule);
    }
    const exclude = css.join(',');
    if (!cards.length) return {exclude, excludedCards:null};
    const results = await Promise.all(cards);
    const nodes = new Set(results.flatMap(result => [...result.matches]));
    return {exclude, excludedCards:{nodes, current:() => results.every(result => result.current())}};
  }

  async function pickRegion(msg) {
    const initial = msg.context ? contextTarget() : null;
    const expectedUrl = msg.expectedUrl || location.href;
    // 手动操作优先，不能让延迟到达的自动配置抢占选区。
    globalThis.byokRegionPicker.stop();
    if (!state.active) state.generation++;
    const generation = state.generation;
    const intent = {};
    state.picking = intent;
    function resume() {
      if (state.picking !== intent) return;
      state.picking = false;
      if (state.active && state.pending.size) scheduleFlush();
    }
    try {
      const cfg = await sendMessage({ type:'byok:page-config', targetLang:msg.targetLang });
      if (!cfg?.ok || state.picking !== intent || generation !== state.generation || location.href !== expectedUrl ||
          (msg.expectedProvider && msg.expectedProvider !== cfg.settings.provider) ||
          (msg.expectedBaseUrl !== undefined && msg.expectedBaseUrl !== cfg.settings.baseUrl)) {
        resume();
        return { ok:false, error:'页面或翻译服务已变化，请重新选择。' };
      }
      const { provider, baseUrl } = cfg.settings;
      const label = provider === 'local' ? '使用 Chrome 本机翻译' : '原文将发送至 ' + new URL(baseUrl).host;
      // 首次选段还没有活动任务，预览和确认都要按本站规则过滤子节点。
      const picking = cfg.reading ? await exclusionsFor(cfg.reading.exclude)
        : {exclude:state.exclude, excludedCards:state.excludedCards};
      if (state.picking !== intent || generation !== state.generation || location.href !== expectedUrl ||
          (picking.excludedCards && !picking.excludedCards.current())) {
        resume();
        return {ok:false, error:'页面或排除区域已变化，请重新选择或重置区域。'};
      }
      const allowed = el => el.isConnected && (msg.paragraph
        ? !!candidateText(el, picking) : isVisible(el, false, picking));
      let saving = false;
      globalThis.byokRegionPicker.start({
        initial, label, isAllowed:allowed, paragraph:!!msg.paragraph, persistent:msg.persistent === true,
        onClose() {
          resume();
          queueMicrotask(() => {
            if (msg.ticket && !saving) void sendMessage({type:'byok:end-picker',ticket:msg.ticket});
          });
        },
        async onSelect({element, action, selector, validRule, checkCard}) {
          resume();
          if (generation !== state.generation || expectedUrl !== location.href || !allowed(element) ||
              (picking.excludedCards && !picking.excludedCards.current())) {
            showBanner('页面已变化，请重新选择。', '知道了', hideBanner);
            return;
          }
          if (action !== 'once') {
            if (!msg.ticket || !selector || !validRule?.()) {
              showBanner('区域已变化，请重新选取。','知道了',hideBanner);
              return;
            }
            // 先撤销当前页的旧范围，避免等待保存时继续发送已经排除的文字。
            saving = true;
            stop();
            const saved = await sendMessage({type:'byok:save-region', action, selector, expectedUrl, ticket:msg.ticket});
            if (!saved.ok) void sendMessage({type:'byok:end-picker',ticket:msg.ticket});
            if (expectedUrl !== location.href) return;
            if (!saved.ok || action === 'exclude') {
              showBanner(saved.ok ? '已跳过此区域。重新翻译时生效。' : saved.error, '知道了', hideBanner);
              return;
            }
            if (!element.isConnected || !validRule()) {
              showBanner('区域已变化，请重新选取。','知道了',hideBanner);
              return;
            }
          }
          const result = await start({
            region:element, include:action === 'include' ? selector : '', checkCard,
            paragraph:msg.paragraph ? paragraphSnapshot(element, picking) : '',
            expectedUrl, expectedProvider:provider, expectedBaseUrl:baseUrl,
            mode:msg.mode, targetLang:msg.targetLang
          });
          if (!result.ok && result.error && !banner) showBanner(result.error);
        }
      });
      return { ok:true };
    } catch (error) {
      resume();
      throw error;
    }
  }

  function listenForPoint() {
    const controller = state.pointController = new AbortController();
    const options = { capture: true, passive: true, signal: controller.signal };
    let position = null;
    let pending = null;

    function cancel() {
      if (pending) clearTimeout(pending.timer);
      pending = null;
    }

    function reset() {
      cancel();
      position = null;
    }

    function underPointer() {
      if (!position || state.blocked || document.hidden || !window.getSelection()?.isCollapsed) return null;
      let focus = document.activeElement;
      while (focus?.shadowRoot?.activeElement) focus = focus.shadowRoot.activeElement;
      if (focus?.closest(EDITABLE)) return null;
      const target = document.elementFromPoint(position.x, position.y);
      if (!target || !isVisible(target)) return null;
      return paragraphAt(target);
    }

    function arm() {
      const el = underPointer();
      if (pending && pending.el === el) return;
      cancel();
      if (!el || recByEl.has(el)) return;
      const text = candidateText(el);
      if (!text || state.els.get(el)?.text === text) return;
      const snapshot = paragraphSnapshot(el);
      const timer = setTimeout(() => {
        pending = null;
        if (underPointer() !== el || paragraphSnapshot(el) !== snapshot) return;
        enqueue(el, text, true);
      }, 320);
      pending = { el, timer };
    }

    window.addEventListener('pointermove', event => {
      if (!event.isTrusted || event.pointerType !== 'mouse') return;
      if (event.buttons || event.ctrlKey || event.altKey || event.metaKey) return reset();
      position = { x: event.clientX, y: event.clientY };
      if (event.shiftKey) arm();
      else cancel();
    }, options);
    window.addEventListener('keydown', event => {
      if (!event.isTrusted || event.repeat) return;
      if (event.key === 'Shift' && !event.ctrlKey && !event.altKey && !event.metaKey) arm();
      else cancel();
    }, options);
    window.addEventListener('keyup', event => {
      if (event.isTrusted && event.key === 'Shift') cancel();
    }, options);
    window.addEventListener('pointerout', event => {
      if (!event.relatedTarget) reset();
    }, options);
    for (const type of ['pointerdown', 'scroll', 'blur', 'visibilitychange']) {
      window.addEventListener(type, reset, options);
    }
    controller.signal.addEventListener('abort', reset, { once: true });
  }

  /* 扫描与监听 */

  function observe(el) {
    if (!state.io) return;
    state.io.observe(el);
  }

  // 合并密集的 DOM 更新。同一子树只扫描最外层节点。
  const SCAN_FLUSH_DELAY = 150;

  function enqueueAdded(node) {
    if (!state.active || state.scope === 'point') return;
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return;
    if (!node.isConnected) return;
    if (originalNodes.has(node) || node.closest('.byok-tr-wrapper')) return;
    if (!isInContentRoot(node) && !(state.contentRoot && node.contains(state.contentRoot))) return;
    for (let i = state.scanQueue.length - 1; i >= 0; i--) {
      const existing = state.scanQueue[i];
      if (!existing.isConnected) {
        state.scanQueue.splice(i, 1);
        continue;
      }
      if (existing === node) return;
      if (existing.contains(node)) return;
      if (node.contains(existing)) state.scanQueue.splice(i, 1);
    }
    state.scanQueue.push(node);
    if (!state.scanTimer) {
      state.scanTimer = setTimeout(flushScan, SCAN_FLUSH_DELAY);
    }
  }

  function flushScan() {
    state.scanTimer = 0;
    if (!state.active) return;
    const batch = state.scanQueue.splice(0, state.scanQueue.length);
    if (!batch.length) return;
    // 单页网站可能保留父容器，用文章详情替换整个卡片或博客列表。
    if (defaultArticle() && (state.previewSelector || state.blogList)) {
      const region = 'article,main,[role="main"]';
      if (batch.some(el => el.isConnected && (el.matches(region) || el.querySelector(region))) &&
          ![...state.contentRoot.querySelectorAll(state.previewSelector || ':scope > article')]
            .some(el => (!state.blogList || matchesArticle(el)) && isVisible(el)) &&
          [...document.querySelectorAll(region)].some(el => isVisible(el))) {
        scanPage();
        return;
      }
    }
    const contentRoot = refreshContentRoot();
    styleCache = new Map();
    try {
      for (const root of batch) {
        if (!root.isConnected || !contentRoot) continue;
        if (root.closest && root.closest('.byok-tr-wrapper')) continue;
        if (root === contentRoot || contentRoot.contains(root)) scan(root);
        else if (root.contains(contentRoot)) scan(contentRoot);
      }
    } finally {
      styleCache.clear();
      styleCache = null;
    }
    if (dirty.size) scheduleRepair();
  }

  function scan(root) {
    if (!state.active || state.scope === 'point' || !root) return;
    if (root.nodeType === Node.DOCUMENT_NODE) root = root.body;
    if (!root || root.nodeType !== Node.ELEMENT_NODE) return;
    const contentRoot = refreshContentRoot();
    if (!contentRoot) return;
    if (root === document.body || root === document.documentElement) root = contentRoot;
    if (root !== contentRoot) {
      if (contentRoot.contains(root)) {
        /* 只扫描变动的子树。 */
      } else if (root.contains(contentRoot)) {
        root = contentRoot;
      } else {
        return;
      }
    }

    const selector = state.previewSelector ? PREVIEW_TEXT
      : defaultArticle() ? MAIN_SELECTOR : FULL_SELECTOR;
    const nodes = root.querySelectorAll(selector);
    if (root.matches(selector)) scanElement(root);
    for (const el of nodes) {
      scanElement(el);
    }

    function scanElement(el) {
      if (recByEl.has(el)) {
        dirty.add(el);
        return;
      }
      const text = candidateText(el);
      if (!text) return;
      // 首屏直接排队，避免等待渲染帧。屏外段落由 IntersectionObserver 按需加载。
      if (nearViewport(el)) {
        if (state.io) state.io.unobserve(el);
        enqueue(el, text);
      } else observe(el);
    }
  }

  function nearViewport(el) {
    const rect = el.getBoundingClientRect();
    const height = window.innerHeight || document.documentElement.clientHeight || 0;
    return rect.bottom >= -500 && rect.top <= height + 500;
  }

  // SPA 会复用节点并改写文字，需同时跟踪已有段落。
  const dirty = new Set();

  function markDirty(node, textAdded = false) {
    if (!state.active || !node) return;
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (!el || !el.closest) return;
    if (el.closest('.byok-tr-wrapper, #byok-banner, #byok-chip')) return;

    // 在途段落还没有 data-byok-id，沿祖先查找已登记的节点。
    let owner = el.closest('[data-byok-id]');
    if (!owner) {
      let cur = el;
      while (cur && cur !== document.documentElement) {
        if (state.els.has(cur)) {
          owner = cur;
          break;
        }
        cur = cur.parentElement;
      }
    }
    if (owner) dirty.add(owner);
    else if (textAdded && state.scope !== 'point') {
      // 空段落也可能通过新增或显示行内标签获得文字。避免重扫外层布局 div。
      const block = el.closest(BLOCK_SELECTOR) || el.closest(defaultArticle() ? MAIN_SELECTOR : FULL_SELECTOR);
      if (block && isInContentRoot(block) && !block.closest(SKIP_CLOSEST) &&
          (block.tagName !== 'DIV' || isParagraphDiv(block))) enqueueAdded(block);
    }
  }

  // 只移除该元素，保留同文缓存。
  function dropQueued(el, entry) {
    if (entry?.skipped) state.stats.skipped -= 1;
    if (entry?.failed) state.stats.failed -= 1;
    if (entry && entry.key) {
      state.running.get(entry.key)?.els.delete(el);
      const pending = state.pending.get(entry.key);
      if (pending) {
        pending.els.delete(el);
        if (!pending.els.size) state.pending.delete(entry.key);
      }
    }
    state.els.delete(el);
    el.removeAttribute('data-byok-error');
  }

  function invalidate(rec, retranslate = true) {
    revealOriginal(rec);
    rec.wrapper.remove();
    state.wraps.delete(rec.id);
    recByEl.delete(rec.el);
    const queued = state.els.get(rec.el);
    if (queued && queued.key === rec.key) dropQueued(rec.el, queued);
    rec.el.removeAttribute('data-byok-id');
    // 原文清空时只移除译文。
    if (retranslate && state.active && rec.el.isConnected && isVisible(rec.el)) observe(rec.el);
  }

  function verifyDirty() {
    for (const el of dirty) {
      if (!el.isConnected) continue;
      const rec = recByEl.get(el);
      if (rec) {
        const codes = [];
        const source = candidateText(el, undefined, codes);
        if (!source) {
          invalidate(rec, false);
          continue;
        }
        if (source !== rec.source || planParagraph(el, source).key !== rec.key) {
          invalidate(rec);
          continue;
        }
        const restored = restoreCode(rec.text, codes);
        if (restored == null) {
          invalidate(rec, false);
          continue;
        }
        if (rec.wrapper.textContent !== restored) rec.wrapper.textContent = restored;
        attach(rec);
        continue;
      }

      // 在途段落按最新原文重新排队。
      if (state.els.has(el)) enqueue(el);
    }
    dirty.clear();
  }

  function scheduleRepair() {
    if (state.repairTimer) return;
    state.repairTimer = setTimeout(() => {
      state.repairTimer = 0;
      verifyDirty();
      for (const rec of state.wraps.values()) {
        if (!rec.el.isConnected || !isInContentRoot(rec.el)) {
          invalidate(rec, false);
          continue;
        }
        if (!rec.el.contains(rec.wrapper) && rec.el.nextSibling !== rec.wrapper) attach(rec);
      }
      for (const [el, entry] of state.els) {
        if (!el.isConnected) dropQueued(el, entry);
      }
    }, 220);
  }

  // 有些框架直接复制已翻译的子树。只清理本轮已登记 ID 的副本，保留原节点。
  function clearCopiedMarks(records) {
    if (!state.wraps.size) return;
    const marked = '[data-byok-id],.byok-tr-wrapper[data-byok-for]';
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE || !node.isConnected || originalNodes.has(node)) continue;
        if (node.matches(marked)) clearCopy(node);
        for (const el of node.querySelectorAll(marked)) clearCopy(el);
      }
    }
    function clearCopy(el) {
      const copy = state.wraps.get(el.dataset.byokFor);
      if (copy && el !== copy.wrapper && el.matches('span.byok-tr-wrapper')) el.remove();
      const rec = state.wraps.get(el.dataset.byokId);
      if (!rec || el === rec.el) return;
      el.removeAttribute('data-byok-id');
      for (const span of el.querySelectorAll('span.byok-tr-source')) {
        if (!originalNodes.has(span)) span.replaceWith(...span.childNodes);
      }
    }
  }

  function setupObservers() {
    if (state.scope === 'point') {
      listenForPoint();
    } else if (!state.io) {
      state.io = new IntersectionObserver(
        (entries, observer) => {
          if (observer !== state.io) return;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            observer.unobserve(entry.target);
            enqueue(entry.target);
          }
        },
        { rootMargin: '500px 0px', threshold: 0.01 }
      );
    }
    if (!state.mo) {
      state.mo = new MutationObserver((records) => {
        if (!state.active || !currentPage()) return;
        clearCopiedMarks(records);
        if ((state.region && !state.region.isConnected) || !matchesRegion()) {
          pauseRegion();
          return;
        }
        if (state.scope === 'point' && !state.els.size) return;
        let touched = false;
        if (!hasContentRoot(records)) {
          const next = state.contentRoot = resolveContentRoot();
          if (next) enqueueAdded(next);
        }
        for (const record of records) {
          const target = record.target;
          const element = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
          const wrapper = element?.closest('.byok-tr-wrapper, #byok-banner, #byok-chip');
          if (wrapper) {
            const rec = state.wraps.get(wrapper.dataset.byokFor);
            if (rec?.wrapper === wrapper && record.type !== 'attributes') dirty.add(rec.el);
            continue;
          }
          if (target.nodeType === Node.ELEMENT_NODE && (record.type === 'childList' ||
              ['class','aria-busy','data-is-streaming','data-turn-status','data-turn','data-testid'].includes(record.attributeName))) {
            const turn = chatTurn(target);
            if (turn) enqueueAdded(turn.closest('[data-turn="assistant"]') || turn);
          }
          if (record.type === 'attributes') {
            if (!isInContentRoot(target) && !target.contains(state.contentRoot)) continue;
            markDirty(target, !target.matches(MAIN_SELECTOR + ',' + REGION_SELECTOR));
            if (state.scope === 'point') {
              for (const el of state.els.keys()) if (target.contains(el)) dirty.add(el);
            }
            enqueueAdded(target);
            touched = true;
            continue;
          }
          if (record.type === 'characterData') {
            markDirty(target, true);
            touched = true;
            continue;
          }
          markDirty(target, [...record.addedNodes].some(node => node.nodeType === Node.TEXT_NODE ||
            (node.nodeType === Node.ELEMENT_NODE && !originalNodes.has(node) &&
              !node.matches(MAIN_SELECTOR + ',' + REGION_SELECTOR + ',.byok-tr-wrapper'))));
          for (const node of record.addedNodes) {
            if (node.nodeType !== Node.ELEMENT_NODE) continue;
            if (node.closest('.byok-tr-wrapper')) continue;
            enqueueAdded(node);
            touched = true;
          }
          if (record.removedNodes.length) touched = true;
        }
        if (touched || dirty.size) scheduleRepair();
      });
      state.mo.observe(document.documentElement, {
        childList: true, characterData: true, subtree: true,
        attributeFilter: ['class', 'style', 'open', 'hidden', 'aria-hidden', 'contenteditable', 'role', 'translate', 'inert', 'lang',
          ...(state.includedCard || state.excludedCards ? ['href'] : []),
          'aria-busy', 'data-is-streaming', 'data-message-author-role', 'data-testid', 'data-turn', 'data-turn-status']
      });
    }
  }

  /* 生命周期 */

  function matchesRegion() {
    if (state.excludedCards && !state.excludedCards.current()) return false;
    if (state.includedCard) {
      const {matches, current} = state.includedCard;
      return matches.size === 1 && matches.has(state.region) && current();
    }
    if (!state.include) return true;
    const matches = document.body?.querySelectorAll(state.include) || [];
    return matches.length === 1 && matches[0] === state.region;
  }

  function snapshot() {
    return {
      active: state.active,
      runToken: state.runToken,
      done: state.stats.done,
      failed: state.stats.failed,
      retryable: !state.blocked && state.stats.failed > 0,
      termsRevision: globalThis.byokCanRefreshTerms() ? state.termsRevision : undefined,
      region: !!state.region,
      regionMissing: state.regionMissing,
      skipped: state.stats.skipped,
      rendered: state.wraps.size,
      pending: state.pending.size + state.running.size,
      localSegments: state.stats.localSegments || 0,
      memoryHits: state.stats.memoryHits || 0,
      chars: state.stats.chars,
      masked: state.stats.masked,
      provider: state.providerLabel,
      providerId: state.provider,
      baseUrl: state.settings?.baseUrl || '',
      model: state.model,
      scope: state.scope,
      translationStyle: state.translationStyle,
      translationScale: state.translationScale,
      mode: state.mode,
      targetLang: state.targetLang,
      lastError: state.stats.lastError
    };
  }

  function scanPage() {
    styleCache = new Map();
    try {
      state.contentRoot = resolveContentRoot();
      if (!state.contentRoot && state.region) return pauseRegion();
      scan(state.contentRoot);
    } finally {
      styleCache = null;
    }
    if (dirty.size) scheduleRepair();
  }

  // 普通目录锚点不换页。路径、查询参数和常见的哈希路由变化后，原任务失效。
  function pageAddress() {
    const {origin, pathname, search, hash} = location;
    return origin + pathname + search + (/^#(?:!|\/)/.test(hash) ? hash : '');
  }

  function currentPage() {
    if (!state.active || state.page === pageAddress()) return true;
    stop();
    return false;
  }

  window.navigation?.addEventListener('currententrychange', currentPage);
  window.addEventListener('popstate', currentPage);
  window.addEventListener('hashchange', currentPage);

  async function start(overrides = {}) {
    currentPage();
    const page = pageAddress();
    if (state.picking) {
      if (overrides.auto) return {ok:false, code:'CANCELLED'};
      globalThis.byokRegionPicker?.stop();
      state.picking = false;
    }
    const scope = !overrides.auto && ['full', 'point'].includes(overrides.scope) ? overrides.scope : 'main';
    const changed = { ok: false, code: 'PRIVACY_CHANGED', error: '页面或翻译服务已更改，请核对后再开始。' };
    const matchesService = settings =>
      (overrides.expectedProvider === undefined || overrides.expectedProvider === settings.provider) &&
      (overrides.expectedBaseUrl === undefined || overrides.expectedBaseUrl === settings.baseUrl);
    const samePage = () => page === pageAddress() &&
      (overrides.expectedUrl === undefined || overrides.expectedUrl === location.href);
    if (!samePage()) return changed;
    if (overrides.expectedRunToken !== undefined &&
        (!state.active || overrides.expectedRunToken !== state.runToken || scope !== state.scope)) {
      return { ok: false, code: 'RUN_EXPIRED', error: '本页翻译已停止或切换，请重新选择。' };
    }
    const region = overrides.region || (overrides.expectedRunToken && state.region) || null;
    const include = overrides.include || (overrides.expectedRunToken && state.include) || '';
    const checkCard = overrides.checkCard || (overrides.expectedRunToken && !include && state.includedCard?.current);
    const paragraph = overrides.paragraph || (overrides.expectedRunToken && state.paragraph) || '';
    if (region && !region.isConnected) return changed;
    if (state.regionMissing) stop();
    if (state.active) {
      if (!matchesService(state.settings)) return changed;
      const expand = state.scope === 'main' && scope === 'full' && !state.regionMissing;
      if (!region && ((!state.region && state.scope === scope) || expand) &&
          (!overrides.targetLang || overrides.targetLang === state.targetLang)) {
        if (overrides.mode && overrides.mode !== state.mode) applyMode(overrides.mode);
        // 扩大范围时沿用缓存、在途任务和剩余额度。
        if (expand) {
          state.include = '';
          state.includedCard = null;
          state.region = null;
          state.paragraph = '';
          state.scope = scope;
          scanPage();
          updateChip();
        }
        return { ok: true, stats: snapshot() };
      }
      stop();
    }

    const generation = ++state.generation;
    const cfg = await sendMessage({ type: 'byok:page-config', targetLang: overrides.targetLang });
    if (generation !== state.generation) return { ok: false, code: 'CANCELLED' };
    if (!cfg || !cfg.ok) {
      showBanner((cfg && cfg.error) || '后台无响应，请刷新页面后重试');
      return { ok: false, error: cfg && cfg.error };
    }

    if (!samePage() || !matchesService(cfg.settings) || (overrides.auto &&
        overrides.readingRevision !== cfg.reading?.revision)) return changed;
    if (cfg.hasKey === false) {
      const keyLabel = cfg.keyLabel || 'API Key';
      const error = `请在设置中填写 ${keyLabel}`;
      showBanner(error);
      return { ok: false, code: 'MISSING_KEY', error };
    }

    if (cfg.permissionOk === false) {
      const error = '请在设置中点「测试连接」并授权';
      showBanner(error);
      return { ok: false, code: 'NEED_ORIGIN', error };
    }
    if (overrides.auto && !cfg.auto) return { ok: false, code: 'CANCELLED' };

    if (cfg.settings.provider === 'local' && !cfg.reading?.days && !cfg.hasGlossary && !('Translator' in self)) {
      const error = '此浏览器不支持内置翻译，请升级 Chrome 或更换引擎';
      showBanner(error);
      return { ok: false, code: 'LOCAL_UNAVAILABLE', error };
    }

    // 后台将本轮配置绑定到令牌，切换引擎或接口会使旧令牌失效。
    const run = await sendMessage({
      type: 'byok:begin-run', provider: cfg.settings.provider, baseUrl: cfg.settings.baseUrl,
      readingRevision: cfg.reading?.revision,
      auto: overrides.auto === true, scope, targetLang: overrides.targetLang || cfg.settings.targetLang
    });
    if (generation !== state.generation || !samePage()) {
      if (run?.runToken) void sendMessage({ type: 'byok:cancel', runToken: run.runToken });
      return samePage() ? { ok: false, code: 'CANCELLED' } : changed;
    }
    if (!run || !run.ok || !run.runToken) {
      const error = run?.error || '后台无响应，请刷新页面后重试';
      showBanner(error);
      return { ok: false, code: run?.code || 'RUN_BEGIN_FAILED', error };
    }
    const rule = region ? include : scope === 'main' ? run.reading?.include || '' : '';
    const [exclusions, includedCard] = await Promise.all([
      exclusionsFor(run.reading?.exclude),
      rule.startsWith('card:') ? resolveCard(rule) : null
    ]);
    if (generation !== state.generation || !samePage()) {
      void sendMessage({ type:'byok:cancel', runToken:run.runToken });
      return samePage() ? {ok:false, code:'CANCELLED'} : changed;
    }
    state.runToken = run.runToken;
    state.page = page;
    state.memory = !!run.reading?.days;
    state.serverUsage = !!run.settings;
    state.exclude = exclusions.exclude;
    state.excludedCards = exclusions.excludedCards;
    state.include = rule;
    state.includedCard = checkCard ? {matches:new Set([region]), current:checkCard} : includedCard;
    state.region = region || (includedCard ? includedCard.matches.values().next().value
      : rule && document.body?.querySelector(rule)) || null;
    state.paragraph = paragraph;
    state.hasGlossary = run.hasGlossary === true;
    state.termsRevision = run.termsRevision;
    state.settings = run.settings || cfg.settings;
    state.provider = state.settings.provider;
    state.providerLabel = cfg.providerLabel || '';
    state.model = state.provider === 'local'
      ? 'Chrome 内置'
      : cfg.classic
        ? '标准翻译'
        : state.settings.model;
    state.targetLang = overrides.targetLang || cfg.settings.targetLang;
    state.maxChars = state.settings.maxCharsPerRequest;
    // 本地翻译按语言对串行执行，避免重叠的下载提示和激活请求。
    state.concurrency = state.provider === 'local' ? 1 : state.settings.concurrency;
    state.budget = state.settings.pageCharBudget || 120000;
    state.blocked = false;

    state.active = true;
    state.scope = scope;
    if ((region && !region.isConnected) || (state.include && state.include !== run.reading?.include) || !matchesRegion()) {
      pauseRegion();
      return { ok:true, stats:snapshot() };
    }
    state.stats = { done: 0, failed: 0, skipped: 0, chars: 0, masked: 0, localSegments: 0, memoryHits: 0, lastError: '' };
    void sendMessage({ type: 'byok:debug', event: 'start' });
    applyMode(overrides.mode || (scope === 'point' ? 'bilingual' : cfg.settings.mode));
    applyStyle(run.settings || cfg.settings);
    setupObservers();
    if (scope === 'point') state.contentRoot = document.body;
    else scanPage();
    updateChip();
    return { ok: true, stats: snapshot() };
  }

  function stop() {
    state.page = '';
    globalThis.byokRegionPicker?.stop();
    state.picking = false;
    state.generation += 1;
    const token = state.runToken;
    state.runToken = '';
    state.refreshing = false;
    state.hasGlossary = false;
    if (token) void sendMessage({ type: 'byok:debug', event: 'restore' });
    state.active = false;
    state.pointController?.abort();
    state.pointController = null;
    state.scope = 'main';
    for (const translator of state.translators.values()) {
      try {
        translator.destroy();
      } catch {
        /* 已经销毁 */
      }
    }
    state.translators.clear();
    state.stats.skipped = 0;
    if (bannerClose) bannerClose();
    state.blocked = false;
    clearTimeout(state.repairTimer);
    state.repairTimer = 0;
    clearTimeout(state.flushTimer);
    state.flushTimer = 0;
    clearTimeout(state.scanTimer);
    state.scanTimer = 0;
    state.scanQueue.length = 0;
    styleCache = null;
    dirty.clear();
    // 只取消当前令牌，避免误停新任务。
    if (token) sendMessage({ type: 'byok:cancel', runToken: token });
    if (state.io) {
      state.io.disconnect();
      state.io = null;
    }
    if (state.mo) {
      clearCopiedMarks(state.mo.takeRecords());
      state.mo.disconnect();
      state.mo = null;
    }
    for (const rec of state.wraps.values()) {
      recByEl.delete(rec.el);
      revealOriginal(rec);
      rec.wrapper.remove();
      rec.el.removeAttribute('data-byok-id');
    }
    for (const el of state.els.keys()) {
      if (el.hasAttribute('data-byok-error')) {
        el.removeAttribute('data-byok-error');
      }
    }
    state.wraps.clear();
    readingPosition = null;
    state.cache.clear();
    state.pending.clear();
    state.running.clear();
    state.els.clear();
    state.inflight.clear();
    state.contentRoot = null;
    state.region = null;
    state.include = '';
    state.exclude = '';
    state.includedCard = null;
    state.excludedCards = null;
    state.paragraph = '';
    state.regionMissing = false;
    state.blogList = false;
    state.previewSelector = '';
    state.hero = null;
    document.documentElement.removeAttribute('data-byok-mode');
    document.documentElement.removeAttribute('data-byok-style');
    document.documentElement.removeAttribute('data-byok-scale');
    removeChip();
    hideBanner();
    publishBallState();
    return { ok: true, stats: snapshot() };
  }

  /* 消息 */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return undefined;

    switch (msg.type) {
      case 'byok:debug-enabled':
        if (state.settings) state.settings.debug = msg.enabled === true;
        return undefined;

      case 'byok:verify-document':
        if (msg.runToken) sendResponse(verifySegments(msg));
        return undefined;

      case 'byok:ping':
        sendResponse({ ok: true, active: state.active });
        return undefined;

      case 'byok:start':
        start({ ...msg, auto: false }).then(sendResponse);
        return true;

      case 'byok:pick-region':
        pickRegion(msg).then(sendResponse, () => sendResponse({ok:false,error:'无法选择区域，请刷新页面。'}));
        return true;

      case 'byok:open-paragraph': {
        const ok = msg.expectedUrl === location.href && openParagraph(contextTarget());
        if (!ok) showBanner('请在已翻译且不超过 5000 字符的段落上操作。','知道了',hideBanner);
        sendResponse({ok});
        return undefined;
      }
      case 'byok:verify-paragraph':
        sendResponse({ok:globalThis.byokVerifyParagraph?.(msg) === true});
        return undefined;
      case 'byok:refresh-terms':
        if (msg.expectedUrl !== location.href || msg.runToken !== state.runToken) {
          sendResponse({ok:false,error:'页面或翻译已变化，请重试。'});
          return undefined;
        }
        globalThis.byokRefreshTerms().then(sendResponse);
        return true;
      case 'byok:retry-failed':
        sendResponse(retryFailed(msg));
        return undefined;

      case 'byok:stop':
        sendResponse(stop());
        return undefined;

      case 'byok:set-mode':
        if (state.active && msg.mode) applyMode(msg.mode);
        sendResponse({ ok: true, stats: snapshot() });
        return undefined;

      case 'byok:toggle-mode':
        if (state.active) applyMode(state.mode === 'bilingual' ? 'translation' : 'bilingual');
        sendResponse({ ok: true, stats: snapshot() });
        return undefined;

      case 'byok:set-style':
        if (state.active) applyStyle(msg);
        sendResponse({ ok: true, stats: snapshot() });
        return undefined;

      case 'byok:get-stats':
        if (state.active && state.runToken && state.serverUsage) {
          const runToken = state.runToken;
          sendMessage({type:'byok:run-usage',runToken}).then(result=>{
            const usage = runToken === state.runToken && result.ok ? result.usage : {};
            sendResponse({ok:true,stats:{...snapshot(),...usage}});
          });
          return true;
        }
        sendResponse({ ok: true, stats: snapshot() });
        return undefined;

      default:
        return undefined;
    }
  });

  // 手动操作优先于延迟到达的自动翻译配置。
  sendMessage({ type: 'byok:page-config' }).then((cfg) => {
    if (state.generation === 0 && cfg?.ok && cfg.auto) start({ auto: true, readingRevision:cfg.reading?.revision });
  });
})();
