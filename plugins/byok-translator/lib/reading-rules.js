/* 正文识别规则随扩展发布。只决定范围，所有候选段落仍需通过可见性和隐私检查。 */
(() => {
  'use strict';
  const BLOCK_SELECTOR = 'p,li,h1,h2,h3,h4,h5,h6,td,th,blockquote,dd,dt,figcaption,summary';
  const MAIN_SELECTOR = BLOCK_SELECTOR + ',div';
  const POST_PREVIEW = 'article[data-testid="post-preview"]';
  const BLOG_BODY = '.post-body,.entry-content,[itemprop="articleBody"]';
  const BLOG_POST = 'article:not([role="comment"],[data-testid="post-preview"]):is(.post,.hentry,:has(> header :is(h1,h2,h3)),:has(> h2):has(p))';
  const COMMENT_BODY = 'div.comment > div.commtext';
  const NEWS_HEADLINE = 'td:has(> .titleline > a[href])';
  const PREVIEW_LINK = 'article:not(:has(h1,article)) a[href]:has(h2):has(h3,p)';
  const PREVIEW_HEADING = 'h1,h2,h3,h4,h5,h6';
  const PREVIEW_TEXT = PREVIEW_HEADING + ',p';
  const HERO = ':is(div,section)[role="banner"]:has(h1 ~ p):not(:has(nav,form,[role="navigation"],[role="menu"]))';
  const SECTION_HEADER = 'header:not([role]):has(> h2)';
  const PRODUCT_SECTION = ':is(div,section):has(> header > h2)';
  const SECTION_SUMMARY = SECTION_HEADER + ' > div:has(a[href])';
  const PRODUCT_CONTROLS = 'a[href],form,dialog,[role="dialog"],[role="menu"],[role="tablist"],[role="tab"]';
  const FRAME_SELECTOR = 'header,nav,aside,footer,[role="navigation"],[role="banner"],[role="complementary"],[role="contentinfo"]';
  const REGION_SELECTOR = FRAME_SELECTOR + ',section,article,main,[role="heading"]';
  const FULL_SELECTOR = MAIN_SELECTOR + ',' + REGION_SELECTOR + ',a[href]';
  // 所有范围都跳过编辑区、隐藏内容和插件自己的控件。
  const EDITABLE = 'input,textarea,select,[contenteditable],[role~="textbox" i],[role~="searchbox" i],[role~="combobox" i]';
  const SKIP_INLINE = [
    EDITABLE, 'pre,script,style,noscript,form,button,[role~="button" i]',
    'svg,canvas,iframe,video,audio,template',
    '[hidden],[aria-hidden="true" i],[inert],[translate="no" i],.notranslate',
    '[aria-busy="true" i],[data-is-streaming="true" i],.result-streaming',
    '.byok-tr-wrapper,#byok-banner,#byok-chip,#byok-ball-host,#byok-selection-host,#byok-region-host'
  ].join(',');
  const SKIP_CLOSEST = 'code,' + SKIP_INLINE;
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'PRE', 'CODE', 'SVG', 'CANVAS', 'IFRAME',
    'TEXTAREA', 'SELECT', 'BUTTON', 'INPUT', 'VIDEO', 'AUDIO', 'TEMPLATE'
  ]);
  const MAX_TEXT = 6000;
  const MIN_TEXT = 2;

  const documentation = new Map([
    ['developer.mozilla.org', 'main article,.main-page-content'],
    ['docs.python.org', 'div.body[role="main"]'],
    ['go.dev', 'main .Documentation,main .Blog']
  ]);

  function create({ state, isHiddenNode, isVisible, styleFor, ownText, normalize }) {
    // 聊天站点只处理有明确角色和结束标记的回答，未知结构保留原文。
    const chat = ['chatgpt.com', 'chat.openai.com', 'claude.ai'].includes(location.hostname);
    const assistant = location.hostname === 'claude.ai'
      ? '.font-claude-response,[data-testid="assistant-message"]'
      : '[data-message-author-role="assistant"]';
    const notAnswer = '[data-message-author-role]:not([data-message-author-role="assistant"]),[data-testid="user-message"],[data-turn]:not([data-turn="assistant"])';
    const unfinished = '.result-streaming,[aria-busy="true" i],[data-is-streaming="true" i],[data-turn-status]:not([data-turn-status="finished"])';
    function isReadingText(el) {
      if (!chat) return true;
      const message = el.closest(assistant);
      if (!message || el.closest(notAnswer)) return false;
      const turn = message.closest('[data-turn="assistant"]') || message;
      // 流式标记可能在回答旁边。明确的忙碌状态优先于复制按钮或已完成标记。
      if (turn.matches(unfinished) || turn.querySelector(unfinished)) return false;
      const done = el.closest('[data-is-streaming="false" i],[data-turn-status="finished"]');
      return !!((done && turn.contains(done)) ||
        turn.querySelector('[data-testid="copy-turn-action-button"]'));
    }

    function chatTurn(el) {
      return chat && el.closest('[data-turn="assistant"],' + assistant);
    }

    function blockedRole(el) {
      return chat && el.matches(notAnswer);
    }
    // 产品页只取首屏标题、简介和有小节标题的模块，跳过同级的菜单、账号栏和操作区。
    function isProductText(el) {
      if (state.hero.contains(el)) {
        const title = state.hero.querySelector('h1');
        return el === title || el === title?.parentElement.querySelector(':scope > p');
      }
      if (!el.matches(PREVIEW_TEXT + ',div')) return false;
      const section = el.closest(PRODUCT_SECTION);
      return section && section !== state.contentRoot && state.contentRoot.contains(section);
    }

    /* 翻译范围 */

    // 选正文区域时只采样可见文本并复用子树得分。实际翻译不受采样上限影响。
    function resolveContentRoot() {
      state.previewSelector = '';
      state.blogList = false;
      state.hero = null;
      if (state.region) return state.region.isConnected ? state.region : null;
      if (state.scope !== 'main' || chat) return document.body;
      const scores = new WeakMap();
      const empty = { length: 0, blocks: 0, frame: false };
      let remaining = 16000;

      function measure(el) {
        if (!el) return empty;
        if (scores.has(el)) return scores.get(el);
        if (remaining <= 0) return empty;
        remaining -= 1;
        if (SKIP_TAGS.has(el.tagName.toUpperCase()) || isHiddenNode(el)) {
          scores.set(el, empty);
          return empty;
        }
        const score = { length: 0, blocks: el.matches(BLOCK_SELECTOR) ? 1 : 0, frame: false };
        const collapsed = el.tagName === 'DETAILS' && !el.open;
        const children = collapsed ? [el.querySelector(':scope > summary')] : el.childNodes;
        for (const child of children) {
          if (!child || remaining <= 0) break;
          if (child.nodeType === Node.TEXT_NODE) {
            score.length += child.length;
            remaining -= 1;
          } else if (child.nodeType === Node.ELEMENT_NODE) {
            const nested = measure(child);
            score.length += nested.length;
            score.blocks += nested.blocks;
            if (nested.frame || child.matches('header,nav,aside,footer')) score.frame = true;
          }
        }
        scores.set(el, score);
        return score;
      }

      function pickLargest(selector, fallback = false) {
        let best = null;
        let bestScore = 0;
        for (const el of document.querySelectorAll(selector)) {
          if (!remaining && !scores.has(el)) continue;
          const { length, blocks, frame } = measure(el);
          if (fallback && (blocks < 2 || length < 200)) continue;
          const score = fallback && frame ? length - 100000 : length;
          // display:contents 不生成自身矩形，正文仍可通过子段落确认。
          if (score > bestScore && (isVisible(el) ||
              (styleFor(el).display === 'contents' && [...el.querySelectorAll(BLOCK_SELECTOR)].some(isVisible)))) {
            best = el;
            bestScore = score;
          }
        }
        return best;
      }

      // GitHub 仓库优先 README，多个正文块的页面保留 main。
      if (/(^|\.)github\.com$/i.test(location.hostname) && document.querySelectorAll('.markdown-body').length === 1) {
        const readme = pickLargest('.markdown-body');
        if (readme) return readme;
      }
      const docs = documentation.get(location.hostname);
      if (docs && document.querySelectorAll(docs).length === 1) {
        const text = pickLargest(docs);
        if (text && measure(text).blocks >= 2) return text;
      }
      const main = pickLargest('main,[role="main"]');
      const article = pickLargest('article,.markdown-body');
      // 论坛可能用表格排列整页。重复的标题或评论才算内容，作者和操作行留给全页模式。
      if (!main && !article) {
        const seen = new Set();
        for (const item of document.querySelectorAll(NEWS_HEADLINE + ',td ' + COMMENT_BODY)) {
          const table = item.closest('table');
          if (!table || !isVisible(item)) continue;
          if (seen.has(table)) return table;
          seen.add(table);
        }
      }
      // 有些方案页把底部按钮区标作 main。保留有段落的 main 和独立文章的优先级。
      if (!article && (!main || (!measure(main).blocks && measure(main).length < 200))) {
        for (const banner of document.querySelectorAll(HERO)) {
          const root = banner.parentElement;
          if (!root || (main && !root.contains(main)) || !root.querySelector(':scope > ' + PRODUCT_SECTION)) continue;
          if (['fixed','sticky'].includes(styleFor(banner).position)) continue;
          const title = banner.querySelector('h1');
          const intro = title?.parentElement.querySelector(':scope > p');
          if (!intro) continue;
          state.hero = banner;
          if (isVisible(title) && isVisible(intro) && normalize(ownText(intro)).length >= 30) return root;
          state.hero = null;
        }
      }
      // 只取主栏内的预览卡，跳过卡片之间的账号、订阅提示。
      if (article?.matches(POST_PREVIEW) && (!main || main.contains(article))) {
        state.previewSelector = POST_PREVIEW;
        return main || document.body;
      }
      // 没有站点标记时，至少两篇独立文章都要把标题和摘要放在同一个链接里。
      if (!main && article?.matches('article') && article.querySelector(PREVIEW_LINK) &&
          [...document.querySelectorAll(PREVIEW_LINK)].some(link => !article.contains(link) && isVisible(link))) {
        state.previewSelector = PREVIEW_LINK;
        return document.body;
      }
      // 同级博客文章按组随滚动处理。只观察这些文章，排除文章之间的订阅栏和其他内容。
      if (article?.matches(BLOG_POST) && (!main || main.contains(article))) {
        const group = article.parentElement;
        if (!group.closest('article') && [...group.children].some(peer =>
          peer !== article && peer.matches(BLOG_POST) && isVisible(peer))) {
          state.blogList = true;
          return group;
        }
      }
      if (article && (!main || main.contains(article) || article.contains(main)) &&
          measure(article).length >= Math.max(200, measure(main).length * 0.5)) return article;
      return main || article || pickLargest('div#main:has(h1):has(p)') ||
        pickLargest('section,div', true) || document.body;
    }

    function matchesArticle(el) {
      if (state.contentRoot.tagName === 'TABLE' && !el.matches(NEWS_HEADLINE) && !el.closest(COMMENT_BODY)) return false;
      if (state.blogList) {
        const post = el.closest('article');
        if (post?.parentElement !== state.contentRoot || !post.matches(BLOG_POST) ||
            el.closest('form,[role="dialog"],[role="comment"]')) return false;
      }
      if (state.hero && !isProductText(el)) return false;
      const preview = el.closest(state.previewSelector || POST_PREVIEW);
      if (state.previewSelector && !preview) return false;
      if (preview?.matches(POST_PREVIEW) && el.closest('article') !== preview) return false;
      // Medium 的标题和摘要共用文章链接。作者、阅读时间等也可能使用 p 标签。
      if (preview && !el.matches(PREVIEW_HEADING) &&
          !(el.matches('p') && el.closest('a[href]')?.querySelector(PREVIEW_HEADING))) return false;
      return true;
    }

    return { resolveContentRoot, matchesArticle, isReadingText, chatTurn, blockedRole };
  }

  globalThis.byokReadingRules = Object.freeze({
    BLOCK_SELECTOR, MAIN_SELECTOR, BLOG_BODY, COMMENT_BODY, PREVIEW_TEXT,
    HERO, SECTION_HEADER, SECTION_SUMMARY, PRODUCT_CONTROLS, FRAME_SELECTOR, REGION_SELECTOR,
    FULL_SELECTOR, EDITABLE, SKIP_INLINE, SKIP_CLOSEST, SKIP_TAGS, MAX_TEXT, MIN_TEXT, create
  });
})();
