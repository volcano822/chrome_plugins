/* 反馈表单仅在扩展设置页打开。用 mailto 调起邮件客户端，由用户确认发送。 */

import {
  FEEDBACK_EMAIL,
  FEEDBACK_MAX_DESCRIPTION,
  buildMailto,
  composeFeedback,
  sanitizePageUrl
} from './lib/feedback.js';

const STYLE = `
  :host { all: initial; }
  * { box-sizing: border-box; }
  .overlay {
    position: fixed;
    inset: 0;
    z-index: 2147483646;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    background: rgba(15, 23, 42, 0.52);
    overscroll-behavior: contain;
    font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    color: #0f172a;
  }
  .dialog {
    width: min(560px, 100%);
    max-height: calc(100vh - 40px);
    overflow: auto;
    border-radius: 16px;
    background: #ffffff;
    box-shadow: 0 24px 60px rgba(15, 23, 42, 0.3);
    color: #0f172a;
  }
  header { display: flex; gap: 12px; padding: 20px 20px 0; align-items: flex-start; }
  .mark {
    flex: none; display: grid; place-items: center; width: 40px; height: 40px;
    border-radius: 13px; background: linear-gradient(145deg, #2563eb, #1d4ed8);
    color: #fff; font-size: 19px; font-weight: 700; line-height: 1;
  }
  .head-copy { min-width: 0; flex: 1 1 auto; }
  .eyebrow { margin: 0 0 2px; color: #2563eb; font-size: 10.5px; font-weight: 700; letter-spacing: .14em; }
  h2 { margin: 0 0 4px; font-size: 20px; line-height: 1.3; }
  .lead { margin: 0; color: #5f6b7a; font-size: 12.5px; }
  .close {
    flex: none; width: 30px; height: 30px; border: 0; border-radius: 8px;
    background: transparent; color: #5f6b7a; font-size: 20px; line-height: 1; cursor: pointer;
  }
  .close:hover { background: #eef2f7; color: #0f172a; }
  form { padding: 16px 20px 20px; }
  .field + .field { margin-top: 14px; }
  label.field-label { display: block; margin-bottom: 5px; font-size: 13px; font-weight: 600; color: #334155; }
  .required, .optional {
    margin-left: 4px; padding: 1px 6px; border-radius: 999px; font-size: 11px; font-weight: 600; vertical-align: 1px;
  }
  .required { background: #eff6ff; color: #2563eb; }
  .optional { background: #eef2f7; color: #5f6b7a; }
  textarea, input[type="email"] {
    width: 100%; padding: 9px 11px; border: 1px solid #cbd5e1; border-radius: 8px;
    background: #f8fafc; color: #0f172a; font: inherit; resize: vertical;
  }
  textarea:focus, input[type="email"]:focus, button:focus-visible, a:focus-visible {
    outline: 3px solid rgba(37, 99, 235, 0.28); outline-offset: 1px; border-color: #2563eb;
  }
  textarea::placeholder, input::placeholder { color: #5f6b7a; opacity: .75; }
  .hint { margin: 5px 0 0; color: #5f6b7a; font-size: 12px; }
  .check-row {
    display: flex; gap: 9px; margin-top: 14px; padding-top: 14px;
    border-top: 1px solid #e2e8f0; cursor: pointer; align-items: flex-start;
  }
  .check-row input { margin-top: 3px; width: 16px; height: 16px; accent-color: #2563eb; }
  .check-row strong { display: block; font-size: 12.5px; font-weight: 600; color: #334155; }
  .check-row em { display: block; margin-top: 2px; font-size: 12px; font-style: normal; color: #5f6b7a; }
  .callout {
    margin: 12px 0; padding: 10px 12px; border: 1px solid #e2e8f0; border-left: 3px solid #b45309;
    border-radius: 8px; background: #fffbeb;
  }
  .callout strong { display: block; margin-bottom: 2px; color: #b45309; font-size: 12px; }
  .callout p { margin: 0; color: #334155; font-size: 12px; }
  .actions { display: flex; flex-wrap: wrap; gap: 9px; }
  button.primary, button.ghost {
    border: 1px solid transparent; border-radius: 8px; padding: 9px 15px;
    font: inherit; font-weight: 600; cursor: pointer;
  }
  button.primary { background: #2563eb; color: #fff; }
  button.primary:hover { background: #1d4ed8; }
  button.ghost { background: #fff; border-color: #cbd5e1; color: #334155; }
  button.ghost:hover { background: #f8fafc; }
  .status { min-height: 18px; margin: 8px 0 0; font-size: 12.5px; color: #0f766e; }
  .status.err { color: #dc2626; }
  .fallback { margin-top: 2px; }
  a { color: #2563eb; }
  @media (max-width: 560px) {
    .overlay { padding: 10px; align-items: flex-end; }
    .dialog { max-height: calc(100vh - 20px); width: 100%; border-radius: 14px; }
    header { padding: 16px 16px 0; }
    form { padding: 12px 16px 16px; }
    .actions button { flex: 1 1 auto; }
  }
`;

/**
 * 打开反馈弹窗。
 * @param {{pageUrl?: string, version?: string, userAgent?: string}} options
 * @returns {{close: () => void}}
 */
export function openFeedbackDialog(options = {}) {
  const context = {
    version: String(options.version || ''),
    userAgent: String(options.userAgent || navigator.userAgent || ''),
    url: String(options.pageUrl || '')
  };

  const host = document.createElement('div');
  host.setAttribute('data-byok-feedback', '');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>${STYLE}</style>
    <div class="overlay">
      <section class="dialog" role="dialog" aria-modal="true" aria-labelledby="byokFbTitle" aria-describedby="byokFbLead">
        <header>
          <div class="mark" aria-hidden="true">译</div>
          <div class="head-copy">
            <p class="eyebrow">反馈</p>
            <h2 id="byokFbTitle">翻译遇到了问题？</h2>
            <p class="lead" id="byokFbLead">点“用邮件发送”后，请在邮件客户端确认发送。扩展不会自动读取页面内容或截图。</p>
          </div>
          <button type="button" class="close" aria-label="关闭反馈">×</button>
        </header>
        <form novalidate>
          <div class="field">
            <label class="field-label" for="byokFbDesc">问题描述 <span class="required">必填</span></label>
            <textarea id="byokFbDesc" rows="5" maxlength="${FEEDBACK_MAX_DESCRIPTION}" required
              placeholder="翻译后段落顺序错乱，或翻译时反复超时。"></textarea>
            <p class="hint"><span class="counter">0</span>/${FEEDBACK_MAX_DESCRIPTION} 字。请说明操作步骤和错误提示。</p>
          </div>
          <div class="field">
            <label class="field-label" for="byokFbEmail">联系邮箱 <span class="optional">选填</span></label>
            <input id="byokFbEmail" type="email" maxlength="254" autocomplete="email" placeholder="需要回复时填写">
            <p class="hint">此邮箱会写入邮件正文。</p>
          </div>
          <label class="check-row">
            <input type="checkbox" class="include-context">
            <span>
              <strong>附带扩展版本和浏览器信息（不含页面内容）</strong>
              <em class="context-preview">浏览器信息可能包含系统版本。默认不附带网页地址。</em>
            </span>
          </label>
          <aside class="callout">
            <strong>关于截图</strong>
            <p>请在发送前手动添加截图附件，注意遮挡隐私信息。</p>
          </aside>
          <div class="actions">
            <button type="submit" class="primary">用邮件发送</button>
            <button type="button" class="ghost copy-btn">复制邮件内容</button>
          </div>
          <p class="status" role="status" aria-live="polite"></p>
          <p class="hint fallback" hidden>
            如未打开邮件客户端，请复制邮件内容，发送到
            <a href="mailto:${FEEDBACK_EMAIL}">${FEEDBACK_EMAIL}</a>。
          </p>
        </form>
      </section>
    </div>`;

  const overlay = root.querySelector('.overlay');
  const dialog = root.querySelector('.dialog');
  const form = root.querySelector('form');
  const description = root.querySelector('#byokFbDesc');
  const email = root.querySelector('#byokFbEmail');
  const includeContext = root.querySelector('.include-context');
  const contextPreview = root.querySelector('.context-preview');
  const counter = root.querySelector('.counter');
  const status = root.querySelector('.status');
  const fallback = root.querySelector('.fallback');
  const closeBtn = root.querySelector('.close');
  const copyBtn = root.querySelector('.copy-btn');

  const previousFocus = document.activeElement;

  function setStatus(text, isError) {
    status.textContent = text || '';
    status.classList.toggle('err', !!isError);
  }

  function updatePreview() {
    if (!includeContext.checked) {
      contextPreview.textContent = '浏览器信息可能包含系统版本。默认不附带网页地址。';
      return;
    }
    const parts = [];
    if (context.version) parts.push('扩展 v' + context.version);
    parts.push('浏览器及系统信息');
    const safeUrl = sanitizePageUrl(context.url);
    if (safeUrl) parts.push('页面地址 ' + safeUrl);
    contextPreview.textContent = '邮件将附带' + parts.join('、') + '。';
  }

  function composition() {
    return composeFeedback({
      description: description.value,
      email: email.value,
      includeContext: includeContext.checked,
      context
    });
  }

  function openMailto(href) {
    // 通过链接打开邮件客户端，保留当前表单。
    const link = document.createElement('a');
    link.href = href;
    link.rel = 'noreferrer';
    link.style.display = 'none';
    root.appendChild(link);
    link.click();
    link.remove();
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 剪贴板不可用时改用文本选区。
    }
    // execCommand 需要在文档中选中文本。
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', '');
    helper.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
    document.body.appendChild(helper);
    helper.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    helper.remove();
    return ok;
  }

  function close() {
    document.removeEventListener('keydown', onKeydown, true);
    if (host.parentNode) host.remove();
    if (typeof options.onClose === 'function') {
      try {
        options.onClose();
      } catch {
        // 回调失败时仍需恢复焦点。
      }
    }
    if (previousFocus && typeof previousFocus.focus === 'function') {
      try {
        previousFocus.focus({ preventScroll: true });
      } catch {
        // 原焦点可能已移除。
      }
    }
  }

  function focusables() {
    return [...dialog.querySelectorAll('button, textarea, input, a[href]')].filter(
      (el) => !el.disabled && el.offsetParent !== null
    );
  }

  function onKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const list = focusables();
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    const active = root.activeElement;
    if (event.shiftKey && (active === first || !dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) close();
  });
  closeBtn.addEventListener('click', close);
  document.addEventListener('keydown', onKeydown, true);

  description.addEventListener('input', () => {
    counter.textContent = String(description.value.length);
    if (status.classList.contains('err')) setStatus('');
  });
  includeContext.addEventListener('change', updatePreview);
  email.addEventListener('input', () => {
    if (status.classList.contains('err')) setStatus('');
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const mail = composition();
    if (!mail.ok) {
      setStatus(mail.error, true);
      description.focus();
      return;
    }
    const href = buildMailto(mail);
    fallback.hidden = false;
    if (href.length > 1900) {
      setStatus('正文较长，请在邮件客户端粘贴。如未复制成功，请点“复制邮件内容”。');
      void copyText(mail.body);
      openMailto(buildMailto({ subject: mail.subject, to: mail.to }));
      return;
    }
    setStatus('请在邮件客户端检查正文和附件后发送。');
    openMailto(href);
  });

  copyBtn.addEventListener('click', async () => {
    const mail = composition();
    if (!mail.ok) {
      setStatus(mail.error, true);
      description.focus();
      return;
    }
    const ok = await copyText(mail.body);
    setStatus(
      ok ? '已复制正文。请粘贴到邮件中，发送到 ' + mail.to + '。' : '复制失败，请手动复制正文。',
      !ok
    );
  });

  document.documentElement.appendChild(host);
  updatePreview();
  counter.textContent = '0';
  description.focus();

  return { close };
}