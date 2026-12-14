/* 生成反馈邮件。环境信息需用户勾选，设置页不传来源地址。 */

export const FEEDBACK_EMAIL = 'feedback@bjgsys.cn';
export const FEEDBACK_SUBJECT = '[BYOK翻译] 问题反馈';
export const FEEDBACK_MAX_DESCRIPTION = 1500;
export const FEEDBACK_MAX_CONTEXT_URL = 300;
export const FEEDBACK_MAX_CONTEXT_UA = 240;

/** 只保留 HTTP(S) 地址的来源与路径。 */
export function sanitizePageUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return (url.origin + url.pathname).slice(0, FEEDBACK_MAX_CONTEXT_URL);
  } catch {
    return '';
  }
}

/** 只校验邮箱格式。 */
export function isValidEmail(raw) {
  const text = String(raw || '').trim();
  if (!text || text.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(text);
}

export function composeFeedback({ description, email, includeContext, context } = {}) {
  const text = String(description || '').replace(/\r\n/g, '\n').trim();
  if (!text) return { ok: false, error: '请先填写问题描述' };
  if (text.length > FEEDBACK_MAX_DESCRIPTION) {
    return { ok: false, error: `问题描述最多 ${FEEDBACK_MAX_DESCRIPTION} 字` };
  }

  const contact = String(email || '').trim();
  if (contact && !isValidEmail(contact)) {
    return { ok: false, error: '邮箱格式有误，可留空' };
  }

  const lines = ['问题描述：', text];

  if (contact) {
    lines.push('', '联系邮箱：' + contact);
  }

  if (includeContext) {
    const version = String((context && context.version) || '').trim().slice(0, 40);
    const ua = String((context && context.userAgent) || '').trim().slice(0, FEEDBACK_MAX_CONTEXT_UA);
    const url = sanitizePageUrl(context && context.url);
    const extra = [];
    if (version) extra.push('扩展版本：' + version);
    if (ua) extra.push('浏览器：' + ua);
    if (url) extra.push('当前页面地址：' + url);
    if (extra.length) {
      lines.push('', '附加信息', ...extra);
    }
  }

  lines.push('', '（如需截图，请在发送前添加附件。）');

  return {
    ok: true,
    subject: FEEDBACK_SUBJECT,
    body: lines.join('\n'),
    to: FEEDBACK_EMAIL
  };
}

/** 将主题和正文编码为邮件链接。 */
export function buildMailto({ subject, body, to = FEEDBACK_EMAIL } = {}) {
  const params = new URLSearchParams();
  if (subject) params.set('subject', subject);
  if (body) params.set('body', body);
  const query = params.toString();
  return `mailto:${to}${query ? '?' + query : ''}`;
}