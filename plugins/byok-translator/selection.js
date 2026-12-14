/* 划词翻译和单段精译。点击后才发起请求，卡片任务独立于整页翻译。 */

(() => {
  if (window.__byokSelectionLoaded) return;
  window.__byokSelectionLoaded = true;

  const HOST_ID = 'byok-selection-host';
  const MAX_CHARS = 5000;
  const LOCAL_CHUNK = 1600;

  const localState = {
    pair: '',
    promise: null
  };

  let host = null;
  let root = null;
  let action = null;
  let card = null;
  let sourceEl = null;
  let statusEl = null;
  let transEl = null;
  let providerEl = null;
  let copyBtn = null;
  let retryBtn = null;
  let closeBtn = null;
  let kindEl = null;
  let engineSelect = null;
  let pinBtn = null;
  let wordBlock = null;
  let wordEl = null;
  let phoneticEl = null;
  let speakBtn = null;
  let wordTransEl = null;
  let sensesEl = null;
  let contextBox = null;
  let contextEl = null;
  let contextTransEl = null;
  let exampleBox = null;
  let exampleSourceEl = null;
  let exampleTransEl = null;
  let feedbackEl = null;

  // 新选区与已固定的卡片互不影响。
  let enabled = true;
  let onlineDictionary = false;
  let pendingSelection = null;
  let selectionId = '';
  let selectionUrl = '';
  let selectedText = '';
  let selectedContext = '';
  let anchorRect = null;
  let requestSeq = 0;
  let actionTimer = 0;
  let scrollRaf = 0;
  let engineOverride = '';
  let currentCfg = null;
  let currentWord = '';
  let currentWordData = null;
  let currentMode = 'text';
  let pinned = false;
  let currentDebugEnabled = false;
  let openLogSeq = -1;
  let paragraph = null;
  const field = name => root.querySelector('[data-' + name + ']');

  chrome.runtime.onMessage.addListener((msg,sender,sendResponse) => {
    if (!msg) return;
    if (msg.type === 'byok:verify-document' && !msg.runToken) {
      sendResponse({ok:enabled && !!selectionId && msg.selectionId === selectionId && location.href === selectionUrl});
      return;
    }
    if (msg.type === 'byok:debug-enabled') currentDebugEnabled = msg.enabled === true;
    if (msg.type === 'byok:selection-enabled') enabled = msg.enabled === true;
    if (msg.type === 'byok:selection-enabled' || msg.type === 'byok:floating-ball' || msg.type === 'byok:dictionary-policy') {
      if (typeof msg.onlineDictionary === 'boolean') onlineDictionary = msg.onlineDictionary;
    }
    if (msg.type === 'byok:reset-selection' || (msg.type === 'byok:stop' && paragraph) ||
        (msg.type === 'byok:selection-enabled' && !enabled)) {
      clearTimeout(actionTimer);
      hideAll();
      destroyCachedLocal();
    }
  });

  /* 基础工具 */

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function elementOf(node) {
    if (!node) return null;
    return node.nodeType === 1 ? node : node.parentElement;
  }

  const EXCLUDE = 'input,textarea,select,button,[contenteditable],[role="textbox"],[hidden],[inert],' +
    '[aria-hidden="true" i],[translate="no" i],.notranslate,script,style,noscript,template,iframe,' +
    '#byok-selection-host,#byok-ball-host,#byok-chip,#byok-banner';

  function excluded(el) {
    if (el.isContentEditable || el.matches(EXCLUDE)) return true;
    const style = getComputedStyle(el);
    return style.display === 'none' || style.visibility !== 'visible' ||
      style.contentVisibility === 'hidden' || Number(style.opacity) === 0;
  }

  // 只检查公共祖先会漏掉选区内的编辑器或隐藏文字。
  function safeRange(range) {
    const common = elementOf(range.commonAncestorContainer);
    if (!common || !common.isConnected || common.getRootNode() !== document) return false;
    for (let el = common; el; el = el.parentElement) {
      if (excluded(el)) return false;
      if (el.matches('details:not([open])') && !el.querySelector(':scope > summary')?.contains(common)) {
        return false;
      }
    }
    if (range.commonAncestorContainer.nodeType === Node.TEXT_NODE) return true;
    const walker = document.createTreeWalker(common, NodeFilter.SHOW_ELEMENT, {
      acceptNode: el => range.intersectsNode(el) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
    });
    for (let el = walker.nextNode(); el; el = walker.nextNode()) {
      if (excluded(el) || el.matches('details:not([open])')) return false;
    }
    return true;
  }

  function cleanSelection(value) {
    return String(value || '')
      .replace(/\u00a0/g, ' ')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  function preview(text, limit = 520) {
    const value = String(text || '');
    return value.length > limit ? value.slice(0, limit) + '…' : value;
  }

  // 仅查询完整单词，避免把 COVID-19 截成 COVID。
  function wordToken(text, node) {
    const lang = elementOf(node)?.closest('[lang]')?.lang || '';
    if (lang && !/^en(?:-|$)/i.test(lang)) return '';
    const word = String(text || '').trim().replace(/^[\p{P}]+|[\p{P}]+$/gu, '');
    return word.length >= 2 && word.length <= 64 && /^[a-z]+(?:['’-][a-z]+)*$/i.test(word) ? word : '';
  }

  // 点击查词后逐节点读取语境，跳过敏感区域。
  function contextSentence(range, selected) {
    if (range.startContainer !== range.endContainer || range.startContainer.nodeType !== Node.TEXT_NODE) return '';
    const block = elementOf(range.startContainer)?.closest(
      'p,li,blockquote,dd,dt,td,th,figcaption,h1,h2,h3,h4,h5,h6,div,article,section,main'
    );
    if (!block) return '';
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        return excluded(node) || node.matches('details:not([open]),.byok-tr-wrapper,pre,code')
          ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      }
    });
    let before = '';
    let after = '';
    let found = false;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n === range.startContainer) {
        before += n.nodeValue.slice(Math.max(0, range.startOffset - 320), range.startOffset);
        after = n.nodeValue.slice(range.endOffset, range.endOffset + 320);
        found = true;
      } else {
        const value = n.nodeType === Node.TEXT_NODE ? n.nodeValue :
          n.matches('br,p,li,div,section,article') ? '\n' : '';
        if (found) after += value.slice(0, 320);
        else before = (before + value.slice(-320)).slice(-320);
      }
      if (found && (after.length >= 320 || /[.?!]\s|[。！？\n]/.test(after))) break;
    }
    if (!found) return '';
    const left = before.split(/(?:[.?!](?=\s)|[。！？\n])/).pop();
    const end = after.search(/[.?!](?=\s)|[。！？\n]/);
    const right = end < 0 ? after : after.slice(0, end + 1);
    const available = 320 - selected.length;
    const leftSize = Math.min(left.length, Math.max(Math.floor(available / 2), available - right.length));
    return cleanSelection(left.slice(left.length - leftSize) + selected + right.slice(0, available - leftSize));
  }

  function translatorLang(code) {
    const tag = String(code || '').toLowerCase();
    if (/^zh-(tw|hk|mo)/.test(tag)) return 'zh-Hant';
    if (/^zh/.test(tag)) return 'zh';
    return tag.split('-')[0] || 'en';
  }

  function guessSourceLang(text) {
    const sample = String(text || '');
    if (/[\u3040-\u30ff]/.test(sample)) return 'ja';
    if (/[\uac00-\ud7af]/.test(sample)) return 'ko';
    if (/[\u0400-\u04ff]/.test(sample)) return 'ru';
    if (/[\u0600-\u06ff]/.test(sample)) return 'ar';
    if (/[\u0900-\u097f]/.test(sample)) return 'hi';
    if (/[\u0e00-\u0e7f]/.test(sample)) return 'th';
    if (/[\u0590-\u05ff]/.test(sample)) return 'he';
    if (/[\u0370-\u03ff]/.test(sample)) return 'el';
    if (/[\u4e00-\u9fff]/.test(sample)) return 'zh';

    const tag = String((document.documentElement && document.documentElement.lang) || '')
      .trim()
      .toLowerCase();
    if (tag) {
      const lang = translatorLang(tag);
      if (lang && lang !== 'zh') return lang;
    }
    return 'en';
  }

  function describeError(error) {
    const name = error && error.name ? error.name : '';
    if (name === 'NotAllowedError') {
      return '无法启动本地翻译，请刷新页面后重试。';
    }
    if (name === 'NotSupportedError' || name === 'InvalidStateError') {
      return '本地翻译不支持这组语言，请更换语言或引擎。';
    }
    if (name === 'QuotaExceededError') {
      return '选中内容过长，请分段翻译。';
    }
    const message = String((error && error.message) || error || '').trim();
    if (/Extension context invalidated/i.test(message)) {
      return '扩展已更新，请刷新页面后重试。';
    }
    return message || '翻译失败，请重试。';
  }

  function sendMessage(message) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('后台响应超时，请重试。'));
      }, 60000);

      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const error = chrome.runtime.lastError;
          if (error) {
            reject(new Error(error.message || '扩展后台没有响应'));
            return;
          }
          resolve(response);
        });
      } catch (error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  /* 选区检测 */

  function readSelection() {
    if (!enabled) return null;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return null;
    try {
      const range = selection.getRangeAt(0);
      // 在输入框中选字时，getSelection 可能仍返回上次的网页选区。
      if (document.activeElement?.matches('input,textarea,select,[contenteditable],[role="textbox"]')) return null;
      if (!safeRange(range)) return null;
      const rect = range.getBoundingClientRect();
      if (!rect || !Number.isFinite(rect.left) || (!rect.width && !rect.height)) return null;
      const text = cleanSelection(selection.toString());
      if (text.length < 2) return null;
      return { text, rect, range, start: range.startContainer, offset: range.startOffset };
    } catch {
      // 选区失效时跳过。
      return null;
    }
  }

  /* 浮层 */

  const STYLE = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    button { font: inherit; cursor: pointer; }

    .action {
      position: fixed;
      display: none;
      align-items: center;
      justify-content: center;
      width: 30px;
      height: 30px;
      padding: 0;
      border: 1px solid rgba(255, 255, 255, 0.24);
      border-radius: 999px;
      background: linear-gradient(145deg, #2563eb 0%, #1d4ed8 48%, #1e3a8a 100%);
      color: #fff;
      box-shadow:
        0 8px 20px rgba(29, 78, 216, 0.34),
        0 2px 5px rgba(15, 23, 42, 0.18),
        inset 0 1px 0 rgba(255, 255, 255, 0.24);
      z-index: 2;
      transform: translateY(3px) scale(0.92);
      opacity: 0;
      transition: opacity 0.14s ease, transform 0.14s ease, box-shadow 0.14s ease;
      pointer-events: auto;
    }
    .action.show {
      display: flex;
      opacity: 1;
      transform: translateY(0) scale(1);
    }
    .action:hover {
      transform: translateY(-1px) scale(1.04);
      box-shadow:
        0 10px 24px rgba(29, 78, 216, 0.4),
        0 2px 6px rgba(15, 23, 42, 0.2),
        inset 0 1px 0 rgba(255, 255, 255, 0.3);
    }
    .action:focus-visible { outline: 2px solid #93c5fd; outline-offset: 3px; }
    .action-glyph {
      font: 800 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      letter-spacing: 0.02em;
    }

    .card {
      position: fixed;
      display: none;
      flex-direction: column;
      width: 360px;
      max-width: calc(100vw - 24px);
      max-height: min(420px, 60vh);
      overflow: hidden;
      border: 1px solid rgba(15, 23, 42, 0.1);
      border-radius: 14px;
      background: #ffffff;
      color: #0f172a;
      font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      box-shadow:
        0 18px 48px rgba(15, 23, 42, 0.18),
        0 3px 10px rgba(15, 23, 42, 0.08),
        inset 0 1px 0 rgba(255, 255, 255, 0.8);
      z-index: 3;
      pointer-events: auto;
      animation: byok-card-in 0.16s ease-out;
    }
    .card.open { display: flex; }
    @keyframes byok-card-in {
      from { opacity: 0; transform: translateY(4px) scale(0.985); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }

    .head {
      display: flex;
      align-items: center;
      gap: 8px;
      flex: 0 0 auto;
      padding: 11px 12px 10px 14px;
      border-bottom: 1px solid rgba(15, 23, 42, 0.07);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      color: #1e3a8a;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.01em;
    }
    .logo {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 19px;
      height: 19px;
      border-radius: 6px;
      background: linear-gradient(145deg, #2563eb, #1e3a8a);
      color: #fff;
      font-size: 10px;
      font-weight: 800;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.24);
    }
    .tag {
      padding: 2px 6px;
      border-radius: 999px;
      background: #eff6ff;
      color: #1d4ed8;
      font-size: 10px;
      font-weight: 600;
      white-space: nowrap;
    }
    .engine-select {
      width: auto;
      max-width: 126px;
      height: 25px;
      padding: 0 2px;
      border: 1px solid rgba(15, 23, 42, 0.1);
      border-radius: 7px;
      background: #f8fafc;
      color: #334155;
      font: 11px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      outline: none;
      cursor: pointer;
    }
    .engine-select:hover { border-color: rgba(29, 78, 216, 0.3); color: #1d4ed8; }
    .engine-select:focus-visible { outline: 2px solid #93c5fd; outline-offset: 1px; }
    .engine-select[disabled] { cursor: default; opacity: 0.55; }
    .engine-select optgroup { color: #64748b; font-weight: 600; }
    .engine-select option { color: #0f172a; font-weight: 400; }
    .spacer { flex: 1 1 auto; }

    .icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      padding: 0;
      border: 0;
      border-radius: 7px;
      background: transparent;
      color: #64748b;
      font-size: 18px;
      line-height: 1;
    }
    .icon-btn:hover { background: #f1f5f9; color: #0f172a; }
    .icon-btn:focus-visible { outline: 2px solid #93c5fd; outline-offset: 1px; }

    .body {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
      padding: 12px 14px 10px;
      overscroll-behavior: contain;
    }
    .source {
      margin: 0 0 10px;
      padding: 8px 10px;
      border-left: 2px solid rgba(37, 99, 235, 0.4);
      border-radius: 0 7px 7px 0;
      background: #f8fafc;
      color: #64748b;
      font-size: 12px;
      line-height: 1.55;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      max-height: 96px;
      overflow: auto;
    }
    .status {
      display: flex;
      align-items: center;
      gap: 8px;
      min-height: 24px;
      color: #475569;
      font-size: 12px;
    }
    .status.error { color: #b42318; align-items: flex-start; }
    .status[hidden] { display: none; }
    .spinner {
      width: 13px;
      height: 13px;
      flex: 0 0 auto;
      border: 2px solid rgba(29, 78, 216, 0.18);
      border-top-color: #1d4ed8;
      border-radius: 50%;
      animation: byok-spin 0.8s linear infinite;
    }
    @keyframes byok-spin { to { transform: rotate(360deg); } }

    .trans {
      margin: 0;
      color: #0f172a;
      font-size: 14px;
      line-height: 1.72;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .trans[hidden] { display: none; }

    .word-block { margin: 0 0 2px; }
    .word-block[hidden] { display: none; }
    .word-line {
      display: flex;
      align-items: baseline;
      flex-wrap: wrap;
      gap: 8px;
      margin: 0;
    }
    .word-title {
      margin: 0;
      color: #0f172a;
      font-size: 25px;
      line-height: 1.2;
      font-weight: 750;
      letter-spacing: -0.015em;
      overflow-wrap: anywhere;
    }
    .phonetic {
      color: #64748b;
      font-size: 12px;
      font-family: "SF Mono", "Cascadia Code", "Roboto Mono", monospace;
    }
    .speak-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      padding: 0;
      border: 1px solid rgba(15, 23, 42, 0.1);
      border-radius: 999px;
      background: #f8fafc;
      color: #1d4ed8;
      font-size: 13px;
      line-height: 1;
    }
    .speak-btn:hover { background: #eff6ff; border-color: rgba(29, 78, 216, 0.3); }
    .word-trans {
      margin: 9px 0 0;
      color: #1e3a8a;
      font-size: 14px;
      font-weight: 650;
      line-height: 1.5;
      overflow-wrap: anywhere;
    }
    .word-trans[hidden] { display: none; }

    .senses { display: grid; gap: 7px; margin: 11px 0 0; }
    .sense {
      display: grid;
      grid-template-columns: 34px minmax(0, 1fr);
      gap: 7px;
      align-items: start;
    }
    .pos {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 20px;
      padding: 0 5px;
      border-radius: 5px;
      background: #eff6ff;
      color: #1d4ed8;
      font-size: 10px;
      font-weight: 700;
      white-space: nowrap;
    }
    .meaning {
      margin: 0;
      color: #334155;
      font-size: 12.5px;
      line-height: 1.65;
      overflow-wrap: anywhere;
    }

    .section {
      margin: 12px 0 0;
      padding: 10px 11px;
      border: 1px solid rgba(15, 23, 42, 0.07);
      border-radius: 9px;
      background: #f8fafc;
    }
    .section[hidden] { display: none; }
    .section-label {
      display: flex;
      align-items: center;
      gap: 5px;
      margin: 0 0 5px;
      color: #94a3b8;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
    }
    .section p {
      margin: 0;
      color: #334155;
      font-size: 12.5px;
      line-height: 1.6;
      overflow-wrap: anywhere;
    }
    .section .translation {
      margin-top: 3px;
      color: #64748b;
      font-size: 12px;
    }
    .example-source mark {
      padding: 0 2px;
      border-radius: 3px;
      background: rgba(37, 99, 235, 0.13);
      color: inherit;
      font-weight: 700;
    }

    .feedback {
      display: flex;
      align-items: center;
      gap: 6px;
      margin: 12px 0 0;
      color: #94a3b8;
      font-size: 10.5px;
    }
    .feedback[hidden] { display: none; }
    .feedback span { flex: 1 1 auto; }
    .vote-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 25px;
      height: 23px;
      padding: 0;
      border: 1px solid rgba(15, 23, 42, 0.09);
      border-radius: 6px;
      background: #fff;
      color: #64748b;
      font-size: 12px;
      line-height: 1;
    }
    .vote-btn:hover { background: #f1f5f9; border-color: rgba(29, 78, 216, 0.25); }
    .vote-btn.done { background: #eff6ff; border-color: rgba(37, 99, 235, 0.3); color: #1d4ed8; }
    .card.word-mode { width: 380px; max-height: min(560px, 72vh); }
    .card.word-mode .source { display: none; }
    .card.paragraph-mode { max-height: min(640px, 84vh); }
    .card.paragraph-mode .section-label, .term-editor .section-label { color: inherit; font-size: 11px; }
    .comparison { margin-block: 8px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 110px; overflow: auto; }
    .tools-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .tools-row[hidden], .section-label[hidden] { display: none; }
    .tools-row label { display: inline-flex; gap: 5px; align-items: center; font-size: 12px; }
    .tools-row input[type="checkbox"] { margin: 0; accent-color: #1d4ed8; }
    .receiver { flex: none; font-size: 12px; font-weight: 600; overflow-wrap: anywhere; padding: 0 14px 8px; }
    .receiver:empty, .preview:empty { display: none; }
    .preview { max-height: 132px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; }
    .term-editor input {
      display: block;
      width: 100%;
      padding: 5px 8px;
      margin-bottom: 7px;
      border: 1px solid #94a3b8;
      border-radius: 6px;
      background: transparent;
      color: inherit;
      font: inherit;
    }
    .term-editor input:focus { outline: 2px solid #93c5fd; outline-offset: 1px; }
    .term-editor [role=status]:not(:empty) { margin: 6px 0; font-size: 12px; overflow-wrap: anywhere; }
    @media (max-width: 390px) {
      .brand > span:nth-child(2) { display: none; }
      .foot { flex-wrap: wrap; }
      .foot-actions { flex-wrap: wrap; justify-content: end; }
    }

    .pin-btn[aria-pressed="true"] {
      background: #eff6ff;
      color: #1d4ed8;
    }

    .foot {
      display: flex;
      align-items: center;
      gap: 8px;
      flex: 0 0 auto;
      padding: 8px 10px 9px 14px;
      border-top: 1px solid rgba(15, 23, 42, 0.07);
      background: #fbfdff;
    }
    .provider {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      color: #94a3b8;
      font-size: 10px;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    .foot-actions { display: flex; align-items: center; gap: 6px; }
    .mini-btn {
      min-height: 26px;
      padding: 0 9px;
      border: 1px solid rgba(15, 23, 42, 0.12);
      border-radius: 7px;
      background: #fff;
      color: #334155;
      font-size: 11px;
      font-weight: 600;
      white-space: nowrap;
    }
    .mini-btn:hover { background: #f8fafc; border-color: rgba(29, 78, 216, 0.3); color: #1d4ed8; }
    .mini-btn:focus-visible { outline: 2px solid #93c5fd; outline-offset: 1px; }
    .mini-btn[disabled] { cursor: default; opacity: 0.45; }
    .mini-btn.primary {
      border-color: transparent;
      background: #1d4ed8;
      color: #fff;
    }
    .mini-btn.primary:hover { background: #1e3a8a; color: #fff; }
    .mini-btn.primary[disabled] { background: #94a3b8; }
    .mini-btn[hidden] { display: none; }

    @media (prefers-color-scheme: dark) {
      .card {
        border-color: rgba(148, 163, 184, 0.22);
        background: #0f172a;
        color: #e2e8f0;
        box-shadow:
          0 18px 48px rgba(0, 0, 0, 0.45),
          0 3px 10px rgba(0, 0, 0, 0.3),
          inset 0 1px 0 rgba(255, 255, 255, 0.06);
      }
      .head, .foot { border-color: rgba(148, 163, 184, 0.14); }
      .brand { color: #bfdbfe; }
      .tag { background: rgba(37, 99, 235, 0.18); color: #93c5fd; }
      .source { background: rgba(148, 163, 184, 0.08); color: #94a3b8; }
      .trans { color: #e2e8f0; }
      .status { color: #94a3b8; }
      .status.error { color: #fca5a5; }
      .engine-select { border-color: rgba(148, 163, 184, 0.24); background: #1e293b; color: #cbd5e1; }
      .engine-select option { background: #1e293b; color: #e2e8f0; }
      .engine-select optgroup { color: #94a3b8; }
      .word-title { color: #e2e8f0; }
      .phonetic { color: #94a3b8; }
      .speak-btn { border-color: rgba(148, 163, 184, 0.24); background: #1e293b; color: #93c5fd; }
      .speak-btn:hover { background: #273449; }
      .word-trans { color: #bfdbfe; }
      .pos { background: rgba(37, 99, 235, 0.18); color: #93c5fd; }
      .meaning { color: #cbd5e1; }
      .section { border-color: rgba(148, 163, 184, 0.14); background: rgba(148, 163, 184, 0.07); }
      .section-label { color: #64748b; }
      .section p { color: #cbd5e1; }
      .section .translation { color: #94a3b8; }
      .example-source mark { background: rgba(96, 165, 250, 0.22); }
      .feedback { color: #64748b; }
      .vote-btn { border-color: rgba(148, 163, 184, 0.24); background: #1e293b; color: #cbd5e1; }
      .vote-btn:hover { background: #273449; }
      .vote-btn.done { background: rgba(37, 99, 235, 0.2); color: #93c5fd; }
      .pin-btn[aria-pressed="true"] { background: rgba(37, 99, 235, 0.2); color: #93c5fd; }
      .foot { background: rgba(15, 23, 42, 0.6); }
      .provider { color: #64748b; }
      .mini-btn { border-color: rgba(148, 163, 184, 0.24); background: #1e293b; color: #cbd5e1; }
      .mini-btn:hover { background: #273449; color: #bfdbfe; }
      .mini-btn.primary { background: #1d4ed8; color: #fff; }
      .mini-btn.primary:hover { background: #1e3a8a; }
      .icon-btn { color: #94a3b8; }
      .icon-btn:hover { background: #1e293b; color: #e2e8f0; }
    }

    @media (prefers-reduced-motion: reduce) {
      .action, .card, .spinner { animation: none !important; transition: none !important; }
    }
  `;

  function ensureUi() {
    if (host && host.isConnected) return;
    host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('data-byok-ui', 'selection');
    host.style.cssText =
      'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:2147483647;';
    root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
      <style>${STYLE}</style>
      <button class="action" type="button" aria-label="翻译选中内容" title="翻译选中内容" aria-hidden="true">
        <span class="action-glyph">译</span>
      </button>
      <section class="card" role="dialog" aria-label="BYOK翻译划词结果" aria-hidden="true">
        <header class="head">
          <div class="brand">
            <span class="logo">译</span>
            <span>BYOK翻译</span>
            <span class="tag" data-kind>划词</span>
          </div>
          <select class="engine-select" data-engine aria-label="切换翻译引擎" title="切换翻译引擎" disabled></select>
          <span class="spacer"></span>
          <button class="icon-btn pin-btn" type="button" data-pin aria-label="固定卡片" title="固定卡片" aria-pressed="false">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4h6l-1 5 4 3v2H6v-2l4-3-1-5Z"/><path d="M12 14v6"/></svg>
          </button>
          <button class="icon-btn" type="button" data-close aria-label="关闭">×</button>
        </header>
        <div class="body">
          <div class="word-block" data-word-block hidden>
            <div class="word-line">
              <h2 class="word-title" data-word></h2>
              <span class="phonetic" data-phonetic></span>
              <button class="speak-btn" type="button" data-speak aria-label="朗读单词" title="朗读单词">▶</button>
            </div>
            <p class="word-trans" data-word-trans hidden></p>
            <div class="senses" data-senses></div>
            <div class="section" data-context hidden>
              <div class="section-label">语境</div>
              <p data-context-text></p>
              <p class="translation" data-context-trans hidden></p>
            </div>
            <div class="section example" data-example hidden>
              <div class="section-label">例句</div>
              <p class="example-source" data-example-source></p>
              <p class="translation" data-example-trans hidden></p>
            </div>
            <div class="feedback" data-feedback hidden>
              <span>这个词的解释有帮助吗？</span>
              <button class="vote-btn" type="button" data-vote="up" aria-label="有帮助">👍</button>
              <button class="vote-btn" type="button" data-vote="down" aria-label="没帮助">👎</button>
            </div>
          </div>
          <div class="source" data-source></div>
          <div data-current hidden>
            <div class="section-label">当前译文</div>
            <div class="comparison" data-current-translation></div>
          </div>
          <div class="status" data-status aria-live="polite"></div>
          <div class="section-label" data-result-label hidden></div>
          <p class="trans" data-trans hidden></p>
          <div class="section" data-precision-panel hidden>
            <div class="tools-row" data-ai-options hidden>
              <label>领域
                <select class="engine-select" data-preset>
                  <option value="general">通用</option>
                  <option value="dev">开发</option>
                  <option value="ai">AI</option>
                  <option value="finance">财报</option>
                  <option value="english">英语学习</option>
                </select>
              </label>
              <label><input type="checkbox" data-include-context>仅本次附上相邻段落</label>
            </div>
            <div class="preview" data-preview></div>
          </div>
          <div class="section term-editor" data-term-editor hidden>
            <div class="section-label" data-term-language></div>
            <input type="text" data-term-source maxlength="80" placeholder="术语原文（最多 80 字符）" aria-label="术语原文" autocomplete="off" spellcheck="false">
            <input type="text" data-term-target maxlength="160" placeholder="指定译法（最多 160 字符）" aria-label="术语译文" autocomplete="off" spellcheck="false">
            <div class="tools-row">
              <label>适用范围
                <select class="engine-select" data-term-scope>
                  <option value="site">仅本站</option>
                  <option value="global">全局</option>
                </select>
              </label>
              <button class="mini-btn" type="button" data-save-term>保存术语</button>
            </div>
            <div role="status" data-term-status></div>
            <button class="mini-btn" type="button" data-refresh-terms hidden>更新受影响段落</button>
          </div>
        </div>
        <div class="receiver" data-receiver aria-live="polite"></div>
        <footer class="foot">
          <span class="provider" data-provider></span>
          <div class="foot-actions">
            <button class="mini-btn" type="button" data-add-term aria-expanded="false" hidden>添加术语</button>
            <button class="mini-btn" type="button" data-retry hidden>重试</button>
            <button class="mini-btn primary" type="button" data-copy disabled>复制译文</button>
            <button class="mini-btn primary" type="button" data-precision hidden>预览中…</button>
          </div>
        </footer>
      </section>
    `;

    action = root.querySelector('.action');
    card = root.querySelector('.card');
    sourceEl = root.querySelector('[data-source]');
    statusEl = root.querySelector('[data-status]');
    transEl = root.querySelector('[data-trans]');
    providerEl = root.querySelector('[data-provider]');
    copyBtn = root.querySelector('[data-copy]');
    retryBtn = root.querySelector('[data-retry]');
    closeBtn = root.querySelector('[data-close]');
    kindEl = root.querySelector('[data-kind]');
    engineSelect = root.querySelector('[data-engine]');
    pinBtn = root.querySelector('[data-pin]');
    wordBlock = root.querySelector('[data-word-block]');
    wordEl = root.querySelector('[data-word]');
    phoneticEl = root.querySelector('[data-phonetic]');
    speakBtn = root.querySelector('[data-speak]');
    wordTransEl = root.querySelector('[data-word-trans]');
    sensesEl = root.querySelector('[data-senses]');
    contextBox = root.querySelector('[data-context]');
    contextEl = root.querySelector('[data-context-text]');
    contextTransEl = root.querySelector('[data-context-trans]');
    exampleBox = root.querySelector('[data-example]');
    exampleSourceEl = root.querySelector('[data-example-source]');
    exampleTransEl = root.querySelector('[data-example-trans]');
    feedbackEl = root.querySelector('[data-feedback]');

    action.addEventListener('mousedown', (event) => {
      if (!event.isTrusted || !enabled) return;
      // 点击时保留选区。
      event.preventDefault();
    });
    action.addEventListener('click', (event) => {
      if (!event.isTrusted || !enabled) return;
      event.preventDefault();
      event.stopPropagation();
      translateSelection();
    });

    engineSelect.addEventListener('change', (event) => {
      if (!event.isTrusted || !card.classList.contains('open') || engineSelect.disabled) return;
      if (paragraph) {
        field('include-context').checked = false;
        void previewParagraph();
        return;
      }
      if (!enabled) return;
      engineOverride = engineSelect.value;
      void reportSelection({
        event: 'engine',
        engine: engineOverride,
        provider: engineOverride
      });
      void retranslateCurrent();
    });

    field('ai-options').addEventListener('change', event => {
      if (event.isTrusted && paragraph && !engineSelect.disabled) void previewParagraph();
    });
    root.addEventListener('click', (event) => {
      if (!event.isTrusted || (!enabled && !paragraph) || !card.classList.contains('open')) return;
      const target = event.target.closest?.('button');
      if (!target || target.disabled || target.hidden) return;
      if (target.hasAttribute('data-precision') && paragraph) {
        if (paragraph.preview) void confirmParagraph();
        else void previewParagraph();
        return;
      }
      if (target.hasAttribute('data-add-term')) return toggleTermEditor();
      if (target.hasAttribute('data-save-term')) return void saveTerm();
      if (target.hasAttribute('data-refresh-terms')) return void refreshTerms();
      if (target.hasAttribute('data-close')) {
        hideAll();
        return;
      }
      if (target.hasAttribute('data-copy')) {
        copyTranslation();
        return;
      }
      if (target.hasAttribute('data-retry')) {
        void reportSelection({ event: 'retry' });
        void retranslateCurrent();
        return;
      }
      if (target.hasAttribute('data-pin')) {
        togglePin();
        return;
      }
      if (target.hasAttribute('data-speak')) {
        speakWord();
        return;
      }
      if (target.hasAttribute('data-vote')) {
        sendFeedback(target.getAttribute('data-vote'));
      }
    });

    document.documentElement.appendChild(host);
  }

  function placeAction(rect) {
    if (!action || !rect) return;
    const size = 30;
    const gap = 8;
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    let left = rect.right + gap;
    let top = rect.bottom + gap;
    if (left + size > vw - 8) left = rect.left - size - gap;
    if (top + size > vh - 8) top = rect.top - size - gap;
    action.style.left = clamp(left, 8, Math.max(8, vw - size - 8)) + 'px';
    action.style.top = clamp(top, 8, Math.max(8, vh - size - 8)) + 'px';
  }

  function showAction(selection) {
    ensureUi();
    const word = onlineDictionary && wordToken(selection.text, selection.start);
    pendingSelection = { ...selection, word };
    action.querySelector('.action-glyph').textContent = word ? '词' : '译';
    action.title = word ? '联网查询英文词典' : '翻译选中内容';
    action.setAttribute('aria-label', action.title);
    placeAction(selection.rect);
    action.classList.add('show');
    action.setAttribute('aria-hidden', 'false');
  }

  function hideAction() {
    pendingSelection = null;
    if (!action) return;
    action.classList.remove('show');
    action.setAttribute('aria-hidden', 'true');
  }

  function cancelSelection() {
    requestSeq += 1;
    if (paragraph?.translatingLocal) destroyCachedLocal();
    if (selectionId) void sendMessage({ type: 'byok:cancel-selection', selectionId }).catch(() => {});
    selectionId = '';
    selectionUrl = '';
  }

  function startSelection() {
    cancelSelection();
    selectionUrl = location.href;
    // HTTP 页面可能缺少 randomUUID。此 ID 只区分任务，不用于授权。
    selectionId = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
    return requestSeq;
  }

  function hideAll() {
    cancelSelection();
    paragraph = null;
    clearTimeout(actionTimer);
    selectedText = '';
    selectedContext = '';
    anchorRect = null;
    currentCfg = null;
    currentDebugEnabled = false;
    engineOverride = '';
    hideAction();
    pinned = false;
    if (pinBtn) {
      pinBtn.setAttribute('aria-pressed', 'false');
      pinBtn.title = '固定卡片';
    }
    currentWord = '';
    currentWordData = null;
    currentMode = 'text';
    if (!card) return;
    for (const el of [sourceEl, transEl, providerEl, statusEl, wordEl, wordTransEl, phoneticEl,
      sensesEl, contextEl, contextTransEl, exampleSourceEl, exampleTransEl, engineSelect]) {
      el.textContent = '';
    }
    for (const key of ['current-translation', 'result-label', 'preview', 'receiver', 'term-status', 'term-language']) {
      field(key).textContent = '';
    }
    field('term-source').value = '';
    field('term-target').value = '';
    field('term-scope').value = 'site';
    field('term-editor').hidden = true;
    field('add-term').setAttribute('aria-expanded', 'false');
    field('refresh-terms').hidden = true;
    field('include-context').checked = false;
    field('preset').value = 'general';
    card.classList.remove('open', 'word-mode', 'paragraph-mode');
    card.setAttribute('aria-hidden', 'true');
  }

  function togglePin() {
    pinned = !pinned;
    if (!pinBtn) return;
    pinBtn.setAttribute('aria-pressed', String(pinned));
    pinBtn.title = pinned ? '取消固定' : '固定卡片';
  }

  function setStatus(message, isError = false, spinner = true) {
    if (!statusEl) return;
    statusEl.hidden = false;
    statusEl.className = 'status' + (isError ? ' error' : '');
    statusEl.textContent = '';
    if (spinner) {
      const dot = document.createElement('span');
      dot.className = 'spinner';
      statusEl.appendChild(dot);
    }
    const text = document.createElement('span');
    text.textContent = message;
    statusEl.appendChild(text);
  }

  function positionCard(rect) {
    if (!card || !rect) return;
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const width = Math.min(paragraph ? 440 : currentMode === 'word' ? 380 : 360, Math.max(260, vw - 24));
    card.style.width = width + 'px';
    const height = Math.min(card.offsetHeight || 260, Math.max(160, vh - 24));
    let left = clamp(rect.left, 12, Math.max(12, vw - width - 12));
    let top = rect.bottom + 10;
    if (top + height > vh - 12) top = rect.top - 10 - height;
    top = clamp(top, 12, Math.max(12, vh - height - 12));
    card.style.left = left + 'px';
    card.style.top = top + 'px';
  }

  function showCard(text, rect, options = {}) {
    ensureUi();
    anchorRect = rect;
    selectedText = text;
    currentMode = options.word ? 'word' : 'text';
    currentWord = options.word || '';
    currentWordData = null;
    const isWord = currentMode === 'word';
    card.classList.toggle('paragraph-mode', !!paragraph);
    card.setAttribute('aria-label', paragraph ? 'BYOK翻译单段精译' : 'BYOK翻译划词结果');
    field('current').hidden = !paragraph;
    field('result-label').hidden = true;
    field('precision-panel').hidden = true;
    field('precision').hidden = true;
    field('precision').textContent = '预览中…';
    field('add-term').hidden = !paragraph;
    field('preset').disabled = false;
    field('include-context').disabled = false;
    copyBtn.classList.toggle('primary', !paragraph);
    field('save-term').disabled = false;
    field('refresh-terms').disabled = false;
    card.querySelector('.body').scrollTop = 0;
    card.classList.toggle('word-mode', isWord);
    kindEl.textContent = paragraph ? '精译' : isWord
      ? '单词'
      : text.length > 80 || text.includes('\n')
        ? '段落'
        : '划词';
    sourceEl.textContent = isWord ? '' : paragraph ? text : preview(text);
    transEl.hidden = true;
    transEl.textContent = '';
    wordBlock.hidden = !isWord;
    wordEl.textContent = isWord ? currentWord : '';
    phoneticEl.textContent = '';
    wordTransEl.hidden = true;
    wordTransEl.textContent = '';
    sensesEl.textContent = '';
    contextBox.hidden = true;
    contextEl.textContent = '';
    contextTransEl.hidden = true;
    contextTransEl.textContent = '';
    exampleBox.hidden = true;
    exampleSourceEl.textContent = '';
    exampleTransEl.hidden = true;
    exampleTransEl.textContent = '';
    feedbackEl.hidden = true;
    providerEl.textContent = '';
    copyBtn.disabled = true;
    copyBtn.textContent = isWord ? '复制' : '复制译文';
    retryBtn.hidden = true;
    engineSelect.disabled = true;
    setStatus(isWord ? '正在查词…' : '正在读取设置…');
    card.classList.add('open');
    card.setAttribute('aria-hidden', 'false');
    requestAnimationFrame(() => positionCard(rect));
  }

  function populateEngines(cfg) {
    currentCfg = cfg;
    field('add-term').hidden = false;
    if (!engineSelect) return;
    const engines = (cfg && cfg.engines) || {};
    const current = engineOverride || (cfg.settings && cfg.settings.provider) || '';
    const classic = Array.isArray(engines.classic) ? engines.classic.slice() : [];
    const ai = Array.isArray(engines.ai) ? engines.ai.slice() : [];
    const has = (list, id) => list.some((item) => item.id === id);
    if (current && !has(classic, current) && !has(ai, current)) {
      ai.unshift({
        id: current,
        label: (cfg && cfg.providerLabel) || '当前引擎',
        kind: 'ai',
        available: true
      });
    }

    engineSelect.textContent = '';
    const addGroup = (label, list) => {
      if (!list.length) return;
      const group = document.createElement('optgroup');
      group.label = label;
      for (const item of list) {
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = String(item.label || item.id).replace('（免 Key）', '');
        option.disabled = item.available === false;
        group.appendChild(option);
      }
      engineSelect.appendChild(group);
    };
    addGroup('传统翻译', classic);
    addGroup('AI 翻译', ai);

    if (!engineSelect.options.length) {
      const option = document.createElement('option');
      option.value = current;
      option.textContent = (cfg && cfg.providerLabel) || '当前引擎';
      engineSelect.appendChild(option);
    }
    engineSelect.value = current;
    if (!engineSelect.value && engineSelect.options.length) {
      engineSelect.selectedIndex = 0;
    }
    engineSelect.disabled = false;
  }

  function engineLabel(id) {
    if (!currentCfg) return '';
    const groups = [
      ...((currentCfg.engines && currentCfg.engines.classic) || []),
      ...((currentCfg.engines && currentCfg.engines.ai) || [])
    ];
    const hit = groups.find((item) => item.id === id);
    return hit ? hit.label : currentCfg.providerLabel || id;
  }

  function selectedEngine() {
    return engineOverride || (currentCfg && currentCfg.settings && currentCfg.settings.provider) || '';
  }

  function isLocalEngine() {
    return selectedEngine() === 'local';
  }

  /* 单段精译。原文、页面地址和代码签名只在本页比较。 */

  function sameParagraph(context) {
    if (!paragraph || !host.isConnected || location.href !== paragraph.url) return false;
    const { wrapper, source } = paragraph;
    const live = globalThis.byokParagraphSource(wrapper);
    if (!live || ['text', 'original', 'translation', 'runToken', 'targetLang', 'signature']
      .some(key => source[key] !== live[key])) return false;
    if (!context) return true;
    const adjacent = globalThis.byokParagraphContext(wrapper);
    return adjacent?.before === context.before && adjacent?.after === context.after &&
      adjacent?.signature === paragraph.contextSignature;
  }

  // 后台在实际请求和回填前复核。仅本次选择的卡片可以回答。
  globalThis.byokVerifyParagraph = msg => {
    const request = paragraph?.request;
    return !!request && !!selectionId && msg.selectionId === selectionId &&
      msg.runToken === request.runToken && msg.text === request.items[0].text &&
      !!msg.context === !!request.context && msg.context?.before === request.context?.before &&
      msg.context?.after === request.context?.after && sameParagraph(request.context);
  };

  globalThis.byokOpenParagraph = wrapper => {
    const source = globalThis.byokParagraphSource?.(wrapper);
    if (!source?.text || !source.translation || !source.runToken || !source.targetLang) return false;
    hideAll();
    paragraph = { wrapper, source: { ...source }, url: location.href };
    showCard(source.original, wrapper.getBoundingClientRect());
    field('current-translation').textContent = source.translation;
    if (source.text.length > MAX_CHARS || source.original.length > MAX_CHARS) {
      renderError(`段落超过 ${MAX_CHARS} 个字符，请划词分段翻译。`, false);
    } else {
      void loadParagraphEngines(requestSeq);
    }
    return true;
  };

  async function loadParagraphEngines(seq) {
    const { runToken, targetLang } = paragraph.source;
    try {
      const cfg = await sendMessage({ type: 'byok:paragraph-engines', runToken, targetLang });
      if (seq !== requestSeq) return;
      if (!cfg?.ok || !cfg.engines?.length) throw new Error(cfg?.error || '没有可用的精译引擎。');
      paragraph.engines = cfg.engines;
      engineSelect.replaceChildren(...cfg.engines.map(engine => new Option(engine.label, engine.id)));
      if (cfg.engines.some(engine => engine.id === cfg.current)) engineSelect.value = cfg.current;
      engineSelect.disabled = false;
      void previewParagraph();
    } catch (error) {
      if (seq === requestSeq) renderError(describeError(error), false);
    }
  }

  function clearParagraphPreview() {
    paragraph.preview = null;
    paragraph.request = null;
    paragraph.contextSignature = undefined;
    if (!transEl.hidden) {
      copyBtn.textContent = '复制译文';
      copyBtn.disabled = false;
    }
    field('receiver').textContent = '';
    field('preview').textContent = '';
    field('precision').textContent = '重新预览';
    field('precision').disabled = false;
    field('include-context').checked = false;
    field('precision-panel').hidden = field('ai-options').hidden;
  }

  function paragraphError(error) {
    cancelSelection();
    clearParagraphPreview();
    if (!sameParagraph()) {
      field('precision-panel').hidden = true;
      field('precision').hidden = true;
      engineSelect.disabled = true;
      field('result-label').hidden = true;
      renderError('原段或页面已变化，请重新打开精译。', false);
      return;
    }
    setStatus(describeError(error), true, false);
    requestAnimationFrame(() => positionCard(anchorRect));
  }

  async function previewParagraph() {
    const { engines, wrapper, source } = paragraph;
    const engine = engines.find(item => item.id === engineSelect.value);
    const include = engine.kind === 'ai' && field('include-context').checked;
    const seq = startSelection();
    clearParagraphPreview();
    field('include-context').checked = include;
    field('ai-options').hidden = engine.kind !== 'ai';
    field('precision-panel').hidden = false;
    const button = field('precision');
    button.hidden = false;
    button.disabled = true;
    button.textContent = '预览中…';
    setStatus('正在生成本机预览…');
    try {
      if (!sameParagraph()) throw new Error('原段已变化。');
      const request = {
        purpose: 'paragraph', runToken: source.runToken, selectionId, provider: engine.id,
        items: [{ id: 'selection', text: source.text }], targetLang: source.targetLang
      };
      if (engine.kind === 'ai') request.preset = field('preset').value;
      if (include) {
        const { before, after, signature } = globalThis.byokParagraphContext(wrapper) || {};
        if (typeof before !== 'string' || typeof after !== 'string' || !(before || after) ||
            before.length + after.length > 600) throw new Error('当前段落没有可用的相邻内容。');
        paragraph.contextSignature = signature;
        request.context = { before, after };
      }
      const result = await sendMessage({ type: 'byok:preview-paragraph', ...request });
      if (seq !== requestSeq) return;
      if (!sameParagraph(request.context)) throw new Error('相邻内容已变化，请重新预览。');
      // 完整命中本机术语时不需要预设或邻段，按默认范围重新生成凭证。
      if (result?.ok && result.chars === 0 && engine.kind === 'ai' && !result.context) {
        field('ai-options').hidden = true;
        if (include) {
          field('include-context').checked = false;
          return previewParagraph();
        }
      }
      if (!result?.ok || !result.ticket || !result.receiver || !result.text ||
          !Number.isSafeInteger(result.chars) || result.chars < 0 || !!result.context !== include) {
        throw new Error(result?.error || '无法核对待翻译内容，请重新预览。');
      }
      const lines = [];
      if (result.context?.before) lines.push('上段　' + result.context.before);
      lines.push('本段　' + result.text);
      if (result.context?.after) lines.push('下段　' + result.context.after);
      field('receiver').textContent = `${result.receiver} · 预计外发 ${result.chars} 个字符`;
      field('preview').textContent = lines.join('\n');
      field('preview').scrollTop = 0;
      paragraph.preview = { ticket: result.ticket, request, expires: performance.now() + 5 * 60 * 1000 };
      statusEl.hidden = true;
      button.textContent = include ? '含邻段精译' : '确认精译';
      button.disabled = false;
      positionCard(anchorRect);
    } catch (error) {
      if (seq === requestSeq) paragraphError(error);
    }
  }

  async function confirmParagraph() {
    const owner = paragraph;
    const { ticket, request, expires } = owner.preview;
    const { engines, wrapper } = owner;
    const engine = engines.find(item => item.id === request.provider);
    const seq = requestSeq;
    // 凭证仅使用一次。失败、换引擎或再译都要重新预览并点击。
    owner.preview = null;
    const controls = [engineSelect, field('preset'), field('include-context'), field('precision')];
    controls.forEach(control => { control.disabled = true; });
    field('precision').textContent = '精译中…';
    setStatus('正在精译…');
    try {
      if (performance.now() >= expires) throw new Error('预览已过期，请重新预览。');
      if (!sameParagraph(request.context)) throw new Error('相邻内容已变化，请重新预览。');
      owner.request = request;
      const payload = { ...request, ticket };
      let text;
      if (engine.kind === 'local') {
        owner.translatingLocal = true;
        const local = await translateLocalSelection(request.items[0].text, request.targetLang, seq, payload);
        if (seq !== requestSeq) return;
        text = local.text;
      } else {
        const result = await sendMessage({ type: 'byok:translate-quick', ...payload });
        if (seq !== requestSeq) return;
        if (!result?.ok) throw new Error(result?.error || '精译失败，请重试。');
        text = result.items?.find(item => item.id === 'selection')?.text;
      }
      if (!sameParagraph(request.context)) throw new Error('相邻内容已变化，请重新预览。');
      if (!text?.trim()) throw new Error('未收到精译结果，请重试。');
      const restored = globalThis.byokRestoreParagraph(wrapper, text.trim());
      if (!restored) throw new Error('引擎未保留段落标记，请重试。');
      clearParagraphPreview();
      field('result-label').textContent = '精译结果 · ' + engine.label;
      field('result-label').hidden = false;
      renderResult(restored, engine.label);
    } catch (error) {
      if (seq === requestSeq) paragraphError(error);
    } finally {
      owner.translatingLocal = false;
      if (paragraph === owner) {
        field('preset').disabled = false;
        field('include-context').disabled = false;
        engineSelect.disabled = field('precision').hidden;
      }
    }
  }

  /* 卡片术语。保存只写入本机词库，更新译文需要单独确认。 */

  function termLanguage() {
    return paragraph?.source.targetLang || currentCfg?.settings.targetLang || 'zh-CN';
  }

  function showTermStatus(message) {
    field('term-status').textContent = message;
    positionCard(anchorRect);
    const body = card.querySelector('.body');
    body.scrollTop = body.scrollHeight;
  }

  function toggleTermEditor() {
    const editor = field('term-editor');
    editor.hidden = !editor.hidden;
    field('add-term').setAttribute('aria-expanded', String(!editor.hidden));
    if (editor.hidden) {
      positionCard(anchorRect);
      return;
    }
    if (!field('term-language').textContent) {
      field('term-language').textContent = '新增术语 · ' + termLanguage();
      const source = currentWord || selectedText;
      const target = currentWordData ? wordTransEl.textContent : transEl.textContent;
      if (source.length <= 80 && !/[\r\n]/.test(source) && (!paragraph || source === paragraph.source.text)) {
        field('term-source').value = source;
        if (target.length <= 160 && !/[\r\n]/.test(target)) field('term-target').value = target;
      }
    }
    showTermStatus(field('term-status').textContent);
    field('term-source').select();
  }

  async function saveTerm() {
    const owner = paragraph || currentCfg;
    const source = field('term-source').value.trim();
    const target = field('term-target').value.trim();
    const scope = field('term-scope').value;
    if (!source || !target) return showTermStatus('请填写术语原文和译文。');
    if (paragraph && !sameParagraph()) return showTermStatus('原段已变化，请重新打开精译。');
    const save = field('save-term');
    save.disabled = true;
    try {
      const result = await sendMessage({ type: 'byok:add-term', source, target, scope, targetLang: termLanguage() });
      if (owner !== (paragraph || currentCfg)) return;
      if (!result?.ok) throw new Error(result?.error || '保存术语失败。');
      if (paragraph && !field('precision').hidden && !engineSelect.disabled) {
        cancelSelection();
        clearParagraphPreview();
        statusEl.hidden = true;
      }
      field('refresh-terms').hidden = !globalThis.byokRefreshTerms || globalThis.byokCanRefreshTerms?.() === false;
      showTermStatus(scope === 'site' ? '已保存为本站术语。' : '已保存为全局术语。');
    } catch (error) {
      if (owner === (paragraph || currentCfg)) showTermStatus(describeError(error));
    } finally {
      if (owner === (paragraph || currentCfg)) save.disabled = false;
    }
  }

  async function refreshTerms() {
    const owner = paragraph || currentCfg;
    const button = field('refresh-terms');
    button.disabled = true;
    try {
      const result = await globalThis.byokRefreshTerms();
      if (owner !== (paragraph || currentCfg)) return;
      if (!result?.ok) throw new Error(result?.error || '更新译文失败。');
      button.hidden = true;
      showTermStatus(result.changed ? `已提交 ${result.changed} 段更新。` : '没有需要更新的段落。');
    } catch (error) {
      if (owner === (paragraph || currentCfg)) showTermStatus(describeError(error));
    } finally {
      if (owner === (paragraph || currentCfg)) button.disabled = false;
    }
  }

  /* 调试日志 */

  function selectionDebugBase() {
    return {
      module: 'selection',
      level: 'info',
      mode: currentMode === 'word' ? 'word' : 'plain',
      chars: selectedText.length,
      engine: selectedEngine(),
      provider: selectedEngine()
    };
  }

  async function reportSelection(entry) {
    if (!currentDebugEnabled) return false;
    const payload = { at: Date.now(), ...selectionDebugBase(), ...entry, module: 'selection' };
    try {
      const res = await sendMessage({ type: 'byok:debug-selection', ...payload });
      return res?.enabled === true;
    } catch {
      /* 调试上报失败不影响翻译 */
    }
    return false;
  }

  async function logSelectionOpen(seq, mode, provider) {
    if (openLogSeq === seq) return;
    openLogSeq = seq;
    await reportSelection({
      event: 'open',
      mode: mode === 'word' ? 'word' : 'plain',
      provider: provider || selectedEngine()
    });
  }

  async function quickTranslate(providerId, items, targetLang, seq) {
    const started = Date.now();
    void reportSelection({ event: 'start', provider: providerId, engine: providerId });
    const { provider, baseUrl } = currentCfg.settings;
    try {
      const response = await sendMessage({
        type: 'byok:translate-quick',
        selectionId,
        defaultProvider: provider,
        engineBaseUrl: baseUrl || '',
        provider: providerId,
        items,
        targetLang
      });
      if (seq !== requestSeq) throw new Error('划词翻译已结束');
      if (!response || !response.ok) {
        const error = new Error((response && response.error) || '翻译失败，请重试。');
        error.code = (response && response.code) || 'QUICK_FAILED';
        throw error;
      }
      void reportSelection({
        event: 'done',
        ms: Date.now() - started,
        code: 'OK',
        provider: providerId,
        engine: providerId
      });
      return response;
    } catch (error) {
      if (seq !== requestSeq) throw error;
      void reportSelection({
        event: 'error',
        ms: Date.now() - started,
        code: (error && error.code) || 'QUICK_FAILED',
        provider: providerId,
        engine: providerId
      });
      throw error;
    }
  }

  function renderResult(text, provider) {
    transEl.hidden = false;
    transEl.textContent = text;
    statusEl.hidden = true;
    providerEl.textContent = provider || '已翻译';
    copyBtn.disabled = false;
    retryBtn.hidden = true;
    requestAnimationFrame(() => positionCard(anchorRect));
  }

  function renderError(message, retryable = true) {
    transEl.hidden = true;
    transEl.textContent = '';
    providerEl.textContent = '';
    copyBtn.disabled = true;
    retryBtn.hidden = !retryable;
    setStatus(message, true, false);
    requestAnimationFrame(() => positionCard(anchorRect));
  }

  /* 单词卡片 */

  function renderHighlighted(el, text, word) {
    el.textContent = '';
    const source = String(text || '');
    const needle = String(word || '').toLowerCase();
    const words = [...source.matchAll(/[a-z]+(?:['’-][a-z]+)*/gi)];
    const stem = value => value.toLowerCase().replace(/(ies|es|s|ed|ing)$/i, '');
    const match = words.find(m => m[0].toLowerCase() === needle) ||
      (stem(needle).length >= 2 && words.find(m => stem(m[0]) === stem(needle)));
    if (!match) {
      el.textContent = source;
      return;
    }
    el.appendChild(document.createTextNode(source.slice(0, match.index)));
    const mark = document.createElement('mark');
    const end = match.index + match[0].length;
    mark.textContent = match[0];
    el.appendChild(mark);
    el.appendChild(document.createTextNode(source.slice(end)));
  }

  function renderWord(data, translations, provider) {
    currentWordData = data;
    wordEl.textContent = data.word || currentWord;
    phoneticEl.textContent = data.phonetic || '';
    phoneticEl.hidden = !data.phonetic;
    const wordTrans = translations.get('word') || '';
    wordTransEl.hidden = !wordTrans;
    wordTransEl.textContent = wordTrans;

    sensesEl.textContent = '';
    (data.definitions || []).forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'sense';
      const pos = document.createElement('span');
      pos.className = 'pos';
      pos.textContent = item.pos || '释义';
      const meaning = document.createElement('p');
      meaning.className = 'meaning';
      meaning.textContent = translations.get('def' + index) || item.meaning || '';
      row.appendChild(pos);
      row.appendChild(meaning);
      sensesEl.appendChild(row);
    });

    const contextText = data.context || '';
    const contextTrans = translations.get('ctx') || '';
    contextBox.hidden = !contextText;
    renderHighlighted(contextEl, contextText, data.word || currentWord);
    contextTransEl.hidden = !contextTrans;
    contextTransEl.textContent = contextTrans;

    const exampleText = data.example || '';
    const exampleTrans = translations.get('ex') || '';
    const showExample = !!exampleText && exampleText !== contextText;
    exampleBox.hidden = !showExample;
    if (showExample) renderHighlighted(exampleSourceEl, exampleText, data.word || currentWord);
    exampleTransEl.hidden = !showExample || !exampleTrans;
    exampleTransEl.textContent = showExample ? exampleTrans : '';

    feedbackEl.hidden = currentCfg?.incognito === true;
    const label = feedbackEl.querySelector('span');
    if (label) label.textContent = '这个词的解释有帮助吗？';
    feedbackEl.querySelectorAll('[data-vote]').forEach((button) => {
      button.disabled = false;
      button.classList.remove('done');
    });

    providerEl.textContent = provider || '已翻译';
    copyBtn.disabled = false;
    copyBtn.textContent = '复制';
    retryBtn.hidden = true;
    statusEl.hidden = true;
    requestAnimationFrame(() => positionCard(anchorRect));
  }

  function wordItems(data) {
    const items = [];
    if (data.word) items.push({ id: 'word', text: data.word });
    (data.definitions || []).forEach((item, index) => {
      if (item.meaning) items.push({ id: 'def' + index, text: item.meaning });
    });
    if (data.context && (isLocalEngine() || currentCfg.settings.remoteContext === true)) {
      items.push({ id: 'ctx', text: data.context });
    }
    if (data.example && data.example !== data.context) items.push({ id: 'ex', text: data.example });
    return items;
  }

  async function translateItems(items, targetLang, seq) {
    const out = new Map();
    if (!items.length) return { map: out, provider: '' };
    if (isLocalEngine()) {
      for (let index = 0; index < items.length; index += 1) {
        if (seq !== requestSeq) return { map: out, provider: '' };
        setStatus(`正在准备本地翻译 ${index + 1}/${items.length}…`);
        const value = await localTranslate(items[index].text, targetLang);
        out.set(items[index].id, value);
      }
      return { map: out, provider: '本地翻译（Chrome 内置）' };
    }

    const providerId = selectedEngine();
    const response = await quickTranslate(providerId, items, targetLang, seq);
    for (const item of response.items || []) {
      if (item && item.id && typeof item.text === 'string') out.set(item.id, item.text);
    }
    return {
      map: out,
      provider: (response.meta && response.meta.provider) || engineLabel(selectedEngine()) || '已翻译'
    };
  }

  function speakWord() {
    if (!currentWord) return;
    if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance !== 'function') {
      speakBtn.title = '当前浏览器不支持朗读';
      return;
    }
    try {
      const voice = window.speechSynthesis.getVoices().find(v => v.localService && /^en(?:-|$)/i.test(v.lang));
      if (!voice) {
        speakBtn.title = '没有可用的本机英文语音';
        setStatus(speakBtn.title, true, false);
        return;
      }
      const utterance = new SpeechSynthesisUtterance(currentWord);
      utterance.voice = voice;
      utterance.lang = voice.lang;
      utterance.rate = 0.9;
      window.speechSynthesis.speak(utterance);
    } catch {
      /* 语音合成失败不影响文字结果 */
    }
  }

  function sendFeedback(vote) {
    if (!currentWord || !feedbackEl || feedbackEl.hidden) return;
    const label = feedbackEl.querySelector('span');
    if (label) label.textContent = '已记录反馈';
    feedbackEl.querySelectorAll('[data-vote]').forEach((button) => {
      button.disabled = true;
      button.classList.toggle('done', button.getAttribute('data-vote') === vote);
    });
    void sendMessage({ type: 'byok:word-feedback', word: currentWord, vote }).catch(() => {});
  }

  /* 本地翻译 */

  function destroyCachedLocal() {
    const current = localState.promise;
    localState.pair = '';
    localState.promise = null;
    if (!current) return;
    Promise.resolve(current)
      .then((translator) => {
        if (translator && typeof translator.destroy === 'function') translator.destroy();
      })
      .catch(() => {
        /* 创建失败时没有可销毁对象 */
      });
  }

  function getLocalTranslator(source, target, onProgress) {
    if (!('Translator' in window) || !window.Translator || typeof window.Translator.create !== 'function') {
      throw new Error('此浏览器不支持内置翻译，请升级 Chrome 或更换引擎。');
    }
    if (!source || !target) throw new Error('无法识别语言，请更换翻译引擎。');
    if (source === target) {
      throw new Error('原文与目标语言相同，无需翻译。');
    }

    const pair = source + '>' + target;
    if (localState.pair === pair && localState.promise) return localState.promise;
    if (localState.promise) destroyCachedLocal();

    const promise = (async () => {
      let availability = 'available';
      if (typeof window.Translator.availability === 'function') {
        try {
          availability = await window.Translator.availability({
            sourceLanguage: source,
            targetLanguage: target
          });
        } catch {
          /* 缺少 availability 时直接尝试创建。 */
        }
      }
      if (availability === 'unavailable') {
        throw new Error('本地翻译不支持这组语言，请更换语言或引擎。');
      }
      return window.Translator.create({
        sourceLanguage: source,
        targetLanguage: target,
        monitor(monitor) {
          if (!monitor || typeof monitor.addEventListener !== 'function') return;
          monitor.addEventListener('downloadprogress', (event) => {
            if (typeof onProgress !== 'function') return;
            const loaded = Number(event && event.loaded);
            onProgress(Number.isFinite(loaded) ? Math.round(loaded * 100) : -1);
          });
        }
      });
    })();

    localState.pair = pair;
    localState.promise = promise;
    return promise.catch((error) => {
      if (localState.promise === promise) {
        localState.pair = '';
        localState.promise = null;
      }
      throw error;
    });
  }

  function splitForLocal(text) {
    const chunks = [];
    let buffer = '';
    for (const line of String(text).split('\n')) {
      const next = buffer ? buffer + '\n' + line : line;
      if (next.length > LOCAL_CHUNK && buffer) {
        chunks.push(buffer);
        buffer = line;
      } else {
        buffer = next;
      }
    }
    if (buffer) chunks.push(buffer);

    const out = [];
    for (const chunk of chunks) {
      if (chunk.length <= LOCAL_CHUNK) {
        out.push(chunk);
        continue;
      }
      for (let i = 0; i < chunk.length;) {
        const end = globalThis.byokTermChunkEnd?.(chunk, i, LOCAL_CHUNK) ?? i + LOCAL_CHUNK;
        out.push(chunk.slice(i, end));
        i = end;
      }
    }
    return out.length ? out : [String(text)];
  }

  async function localTranslate(text, targetLang, onProgress, sourceLang = guessSourceLang(text)) {
    const started = Date.now();
    const seq = requestSeq;
    const trace = currentDebugEnabled ? await sendMessage({ type: 'byok:debug-session' }).catch(() => null) : null;
    if (seq !== requestSeq) return '';
    const chunks = splitForLocal(text);
    const target = translatorLang(targetLang);
    const report = (response) => {
      if (!trace?.ok || seq !== requestSeq || !currentDebugEnabled) return;
      void reportSelection({
        event: 'exchange', debugSession: trace.id, provider: 'local', engine: 'local',
        ms: Date.now() - started, chars: text.length, code: response.error || 'OK',
        request: { body: { text, sourceLang, targetLang: target, chunks } },
        response
      });
    };
    try {
      const translator = await getLocalTranslator(sourceLang, target, onProgress);
      const parts = [];
      for (const chunk of chunks) {
        if (seq !== requestSeq) return '';
        const value = await translator.translate(chunk);
        parts.push(String(value || ''));
      }
      const body = parts.join('\n');
      if (!body.trim()) throw new Error('本地模型未返回译文，请重试。');
      report({ body });
      return body.trim();
    } catch (error) {
      report({ error: error.name || 'LOCAL_FAILED' });
      throw error;
    }
  }

  // 普通划词和精译共用本机术语还原。精译始终先核销预览凭证。
  async function translateLocalSelection(text, targetLang, seq, payload) {
    let prepared;
    let sourceLang = guessSourceLang(text);
    if (payload || currentCfg.hasGlossary) {
      const res = await sendMessage({
        type: 'byok:prepare-local-terms', quick: true, selectionId, targetLang,
        items: [{ id: 'selection', text }], ...payload
      });
      if (seq !== requestSeq) return;
      prepared = res?.items?.find(item => item.id === 'selection');
      if (!res?.ok || typeof prepared?.text !== 'string' || !Array.isArray(prepared.terms)) {
        throw new Error(res?.error || '术语匹配失败，请重新选中。');
      }
      if (prepared.direct != null) {
        return { text: prepared.direct, provider: '术语库' };
      }
      // 只移除本次生成的标记。剩余英文仍需翻译，纯中文可直接填回术语。
      if (prepared.terms.length && targetLang === 'zh-CN' && sourceLang === 'zh') {
        const empty = prepared.terms.map(([marker]) => [marker, '']);
        const rest = globalThis.byokRestoreTerms?.(prepared.text, empty);
        if (rest == null) throw new Error('术语标记无效，请刷新页面后重试。');
        const other = rest.replace(/\p{Script=Han}/gu, '');
        if (/\p{L}/u.test(other)) sourceLang = guessSourceLang(other);
        else if (/\p{Script=Han}/u.test(rest) && !/^(ja|ko|zh-(tw|hk|mo|hant))\b/i.test(document.documentElement.lang)) {
          return { text: globalThis.byokRestoreTerms(prepared.text, prepared.terms), provider: '术语库' };
        }
      }
    }
    const raw = await localTranslate(prepared ? prepared.text : text, targetLang, (progress) => {
      if (seq !== requestSeq) return;
      setStatus(progress >= 0 ? `正在下载本地模型 ${progress}%` : '正在准备本地翻译…');
    }, sourceLang);
    if (seq !== requestSeq) return;
    const translated = prepared?.terms?.length ? globalThis.byokRestoreTerms?.(raw, prepared.terms) : raw;
    if (translated == null) throw new Error('模型未保留术语标记，请重试。');
    return { text: translated };
  }

  /* 翻译流程 */

  // 重试和临时切换引擎时，沿用打开卡片时的配置。
  async function translateSelection() {
    const picked = pendingSelection;
    const live = readSelection();
    if (!picked || !live || picked.text !== live.text || picked.start !== live.start || picked.offset !== live.offset) {
      hideAction();
      return;
    }

    hideAll();
    const { text, rect } = live;
    showCard(text, rect);
    if (text.length > MAX_CHARS) {
      renderError(`已选 ${text.length} 个字符，超过 ${MAX_CHARS} 个字符的上限。请分段翻译。`, false);
      return;
    }

    const seq = startSelection();
    try {
      const cfg = await sendMessage({ type: 'byok:page-config' });
      if (seq !== requestSeq) return;
      if (!cfg?.ok || !cfg.settings?.provider) throw new Error(cfg?.error || '读取设置失败，请重新选中。');
      currentDebugEnabled = cfg.settings.debug === true;
      onlineDictionary = cfg.settings.onlineDictionary === true;
      const word = picked.word && onlineDictionary && wordToken(text, live.start);
      if (word) {
        showCard(text, rect, { word });
        // 等待配置时页面可能变为可编辑，提取语境前再次检查。
        if (safeRange(live.range) && live.range.startContainer === live.start &&
            live.range.startOffset === live.offset && cleanSelection(live.range.toString()) === text) {
          selectedContext = contextSentence(live.range, text);
        }
        void logSelectionOpen(seq, 'word', cfg.settings.provider);
        const dict = await sendMessage({
          type: 'byok:word-data',
          selectionId,
          word,
          context: selectedContext
        });
        if (seq !== requestSeq) return;
        if (dict?.ok && dict.data) {
          // 只使用词典原有例句，避免把网页语境当作例句发出。
          const example = dict.data.definitions?.find(item => item.example && item.example !== selectedContext)?.example;
          currentWordData = { ...dict.data, context: selectedContext, example: String(example || '').slice(0, 320) };
        } else if (['NOT_FOUND', 'DICT_NETWORK'].includes(dict?.code)) {
          showCard(text, rect);
        } else {
          throw new Error(dict?.error || '查词已停止，请重新选中。');
        }
      }
      populateEngines(cfg);
      if (!currentWordData) void logSelectionOpen(seq, 'plain', selectedEngine());
      await translateCurrent(seq);
    } catch (error) {
      if (seq === requestSeq) renderError(describeError(error), false);
    }
  }

  function retranslateCurrent() {
    if (!currentCfg || !selectedText || selectedText.length > MAX_CHARS || !card?.classList.contains('open')) return;
    return translateCurrent(startSelection());
  }

  async function translateCurrent(seq) {
    const targetLang = currentCfg.settings.targetLang || 'zh-CN';
    const providerId = selectedEngine();
    const text = selectedText;
    retryBtn.hidden = true;
    copyBtn.disabled = true;
    transEl.hidden = true;
    providerEl.textContent = engineLabel(providerId);
    try {
      if (currentWordData) {
        setStatus('正在翻译释义…');
        const { map, provider } = await translateItems(wordItems(currentWordData), targetLang, seq);
        if (seq === requestSeq) renderWord(currentWordData, map, provider);
        return;
      }
      if (providerId === 'local') {
        setStatus('正在准备本地翻译…');
        const result = await translateLocalSelection(text, targetLang, seq);
        if (seq === requestSeq) renderResult(result.text, result.provider || engineLabel(providerId) || '本地翻译（Chrome 内置）');
        return;
      }
      setStatus('正在翻译…');
      const response = await quickTranslate(providerId, [{ id: 'selection', text }], targetLang, seq);
      if (seq !== requestSeq) return;
      const item = response.items?.find(entry => entry?.id === 'selection');
      if (!item?.text?.trim()) throw new Error('未收到译文，请重试。');
      renderResult(item.text.trim(), response.meta?.provider || engineLabel(providerId));
    } catch (error) {
      if (seq !== requestSeq) return;
      const retryable = !['RUN_EXPIRED', 'CANCELLED', 'DICTIONARY_DISABLED', 'CONTEXT_DISABLED'].includes(error.code);
      if (currentWordData) {
        renderWord(currentWordData, new Map(), engineLabel(providerId));
        setStatus(describeError(error), true, false);
        retryBtn.hidden = !retryable;
      } else {
        renderError(describeError(error), retryable);
      }
    }
  }

  function wordCopyText() {
    const lines = [];
    if (wordEl && wordEl.textContent) lines.push(wordEl.textContent);
    if (phoneticEl && !phoneticEl.hidden && phoneticEl.textContent) lines.push(phoneticEl.textContent);
    if (wordTransEl && !wordTransEl.hidden && wordTransEl.textContent) lines.push(wordTransEl.textContent);
    if (sensesEl) {
      sensesEl.querySelectorAll('.sense').forEach((row) => {
        const pos = row.querySelector('.pos');
        const meaning = row.querySelector('.meaning');
        if (meaning && meaning.textContent) {
          lines.push(`${pos && pos.textContent ? pos.textContent + ' ' : ''}${meaning.textContent}`);
        }
      });
    }
    if (contextBox && !contextBox.hidden && contextEl.textContent) {
      lines.push('语境：' + contextEl.textContent);
      if (!contextTransEl.hidden && contextTransEl.textContent) lines.push(contextTransEl.textContent);
    }
    if (exampleBox && !exampleBox.hidden && exampleSourceEl.textContent) {
      lines.push('例句：' + exampleSourceEl.textContent);
      if (!exampleTransEl.hidden && exampleTransEl.textContent) lines.push(exampleTransEl.textContent);
    }
    return lines.join('\n');
  }

  async function copyTranslation() {
    const seq = requestSeq;
    const text = currentMode === 'word' && currentWordData
      ? wordCopyText()
      : transEl && !transEl.hidden
        ? transEl.textContent
        : '';
    if (!text) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.cssText =
          'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;';
        if (seq !== requestSeq) return;
        root.appendChild(area);
        try {
          area.select();
          ok = document.execCommand('copy');
        } finally {
          area.remove();
        }
      } catch {
        ok = false;
      }
    }
    if (seq !== requestSeq) return;
    copyBtn.textContent = ok ? '已复制' : '复制失败';
    copyBtn.disabled = true;
    setTimeout(() => {
      if (!copyBtn || seq !== requestSeq) return;
      copyBtn.textContent = currentMode === 'word' ? '复制' : '复制译文';
      copyBtn.disabled = !(currentMode === 'word' && currentWordData) && !(transEl && !transEl.hidden && transEl.textContent);
    }, 1400);
  }

  /* 事件绑定 */

  function scheduleSelectionCheck() {
    clearTimeout(actionTimer);
    actionTimer = setTimeout(() => {
      if (!document.hasFocus || !document.hasFocus()) return;
      const selection = readSelection();
      if (selection) showAction(selection);
      else hideAction();
    }, 10);
  }

  document.addEventListener('mouseup', (event) => {
    if (!event.isTrusted || !enabled || event.button !== 0) return;
    if (event.composedPath && event.composedPath().includes(host)) return;
    scheduleSelectionCheck();
  }, true);

  document.addEventListener('keyup', (event) => {
    if (!event.isTrusted || (!enabled && !paragraph)) return;
    const key = String(event.key || '');
    if (key === 'Escape') {
      hideAll();
      return;
    }
    if (!enabled || event.composedPath().includes(host)) return;
    if (key === 'Shift' || key.startsWith('Arrow') || key === 'Home' || key === 'End') {
      scheduleSelectionCheck();
    }
  }, true);

  document.addEventListener('selectionchange', () => {
    if (!enabled || !pendingSelection) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) hideAction();
  });

  document.addEventListener('mousedown', (event) => {
    if (!event.isTrusted || (!enabled && !paragraph)) return;
    if (event.composedPath && event.composedPath().includes(host)) return;
    if (pinned) return;
    hideAll();
  }, true);

  function handleScroll() {
    if ((!enabled && !paragraph) || scrollRaf || !host) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      hideAction();
      if (!pinned && card?.classList.contains('open')) hideAll();
    });
  }

  window.addEventListener('scroll', handleScroll, true);
  window.addEventListener('resize', () => {
    hideAction();
    if (pinned) positionCard(anchorRect);
    else hideAll();
  }, true);
  window.addEventListener('pagehide', hideAll);
  void sendMessage({ type: 'byok:ball-config' }).then(cfg => {
    if (cfg?.ok) onlineDictionary = cfg.onlineDictionary === true;
  }).catch(() => {});
})();
