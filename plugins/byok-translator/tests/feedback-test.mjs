import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  FEEDBACK_EMAIL,
  FEEDBACK_MAX_DESCRIPTION,
  FEEDBACK_SUBJECT,
  buildMailto,
  composeFeedback,
  isValidEmail,
  sanitizePageUrl
} from '../lib/feedback.js';

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error('    ' + ((error && error.message) || error).split('\n')[0]);
  }
}

function read(rel) {
  return readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
}

function summary(label) {
  console.log(`${label}: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

console.log('feedback');

test('收件人固定为项目邮箱', () => {
  assert.equal(FEEDBACK_EMAIL, 'feedback@bjgsys.cn');
  assert.equal(FEEDBACK_SUBJECT, '[BYOK翻译] 问题反馈');
});

test('问题描述必填且会去掉首尾空白', () => {
  const empty = composeFeedback({ description: '   ' });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /问题描述/);

  const ok = composeFeedback({ description: '  翻译后段落顺序错乱  ' });
  assert.equal(ok.ok, true);
  assert.equal(ok.body.includes('翻译后段落顺序错乱'), true);
  assert.equal(ok.body.startsWith('问题描述：'), true);
});

test('超长描述被拒绝', () => {
  const res = composeFeedback({ description: 'a'.repeat(FEEDBACK_MAX_DESCRIPTION + 1) });
  assert.equal(res.ok, false);
  assert.match(res.error, /1500/);
});

test('默认不带版本、UA 和页面地址', () => {
  const res = composeFeedback({
    description: '按钮没反应',
    includeContext: false,
    context: { version: '1.0.0', userAgent: 'UA/1.0', url: 'https://example.com/a?q=secret#x' }
  });
  assert.equal(res.ok, true);
  assert.equal(res.body.includes('扩展版本'), false);
  assert.equal(res.body.includes('UA/1.0'), false);
  assert.equal(res.body.includes('example.com'), false);
});

test('勾选后才附带环境信息，且页面地址去掉 query 与 hash', () => {
  const res = composeFeedback({
    description: '按钮没反应',
    includeContext: true,
    context: { version: '1.0.0', userAgent: 'UA/1.0', url: 'https://example.com/a?q=secret#x' }
  });
  assert.equal(res.body.includes('扩展版本：1.0.0'), true);
  assert.equal(res.body.includes('浏览器：UA/1.0'), true);
  assert.equal(res.body.includes('当前页面地址：https://example.com/a'), true);
  assert.equal(res.body.includes('secret'), false);
});

test('非 http(s) 页面地址不会被附带', () => {
  assert.equal(sanitizePageUrl('chrome://extensions'), '');
  assert.equal(sanitizePageUrl(''), '');
  assert.equal(sanitizePageUrl('not a url'), '');

  const res = composeFeedback({
    description: '受限页面',
    includeContext: true,
    context: { version: '1.0.0', url: 'chrome://extensions' }
  });
  assert.equal(res.body.includes('当前页面地址'), false);
});

test('联系邮箱选填，格式错误时拒绝', () => {
  const withMail = composeFeedback({ description: '问题', email: 'a@b.com' });
  assert.equal(withMail.ok, true);
  assert.equal(withMail.body.includes('联系邮箱：a@b.com'), true);

  const bad = composeFeedback({ description: '问题', email: 'a@b' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /邮箱/);

  const blank = composeFeedback({ description: '问题', email: '   ' });
  assert.equal(blank.ok, true);
  assert.equal(blank.body.includes('联系邮箱'), false);
});

test('邮箱格式校验边界', () => {
  assert.equal(isValidEmail('you@example.com'), true);
  assert.equal(isValidEmail('a.b+c@sub.example.co'), true);
  assert.equal(isValidEmail('a@b'), false);
  assert.equal(isValidEmail('a b@example.com'), false);
  assert.equal(isValidEmail(''), false);
});

test('mailto 链接编码主题与正文且可还原', () => {
  const mail = composeFeedback({
    description: '第一行\n第二行：中文 & 符号',
    includeContext: true,
    context: { version: '1.0.0', userAgent: 'UA', url: 'https://example.com/p' }
  });
  assert.equal(mail.ok, true);
  const href = buildMailto(mail);
  assert.equal(href.startsWith('mailto:feedback@bjgsys.cn?'), true);
  assert.equal(href.includes(' '), false, '链接里不应出现裸空格');
  assert.equal(href.includes('\n'), false, '链接里不应出现裸换行');

  const query = new URLSearchParams(href.slice(href.indexOf('?') + 1));
  assert.equal(query.get('subject'), FEEDBACK_SUBJECT);
  assert.equal(query.get('body'), mail.body);
  assert.equal(query.get('body').includes('第一行\n第二行：中文 & 符号'), true);
});

test('反馈弹窗使用 dialog 语义、遮罩、Esc 与焦点管理', () => {
  const js = read('feedback-dialog.js');
  assert.equal(js.includes('role="dialog"'), true);
  assert.equal(js.includes('aria-modal="true"'), true);
  assert.equal(js.includes("event.key === 'Escape'"), true);
  assert.equal(js.includes("event.key !== 'Tab'"), true);
  assert.equal(js.includes('previousFocus'), true);
  assert.equal(js.includes("event.target === overlay"), true);
  assert.equal(js.includes('attachShadow'), true);
  assert.equal(js.includes('z-index: 2147483646'), true);
  assert.equal(js.includes('max-height: calc(100vh - 40px)'), true);
  assert.equal(js.includes('@media (max-width: 560px)'), true);
});

test('弹窗保留字段、邮件发送与截图说明', () => {
  const js = read('feedback-dialog.js');
  assert.equal(js.includes('翻译遇到了问题？'), true);
  assert.equal(js.includes('问题描述'), true);
  assert.equal(js.includes('联系邮箱'), true);
  assert.equal(js.includes('不含页面内容'), true);
  assert.equal(js.includes('用邮件发送'), true);
  assert.equal(js.includes('复制邮件内容'), true);
  assert.equal(js.includes('手动添加截图附件'), true);
  assert.equal(js.includes('不会自动读取页面内容'), true);
  assert.equal(js.includes('buildMailto'), true);
});

test('反馈在扩展设置页打开，不向内容页传递表单', () => {
  assert.equal(existsSync(new URL('../feedback.html', import.meta.url)), false);
  assert.equal(existsSync(new URL('../feedback.css', import.meta.url)), false);
  assert.equal(existsSync(new URL('../feedback.js', import.meta.url)), false);

  const bg = read('background.js');
  assert.equal(bg.includes('feedback.html'), false);
  assert.equal(bg.includes("type: 'byok:feedback-open'"), false);
  assert.equal(bg.includes('chrome.tabs.create({ url: target })'), false);
});

test('设置页反馈按钮走本地弹窗', () => {
  const html = read('options.html');
  assert.equal(html.includes('id="feedbackBtn"'), true);
  assert.equal(html.includes('feedback.html'), false);
  assert.equal(html.includes('github.com/volcano822/chrome_plugins/issues'), false);

  const js = read('options.js');
  assert.equal(js.includes("import { openFeedbackDialog } from './feedback-dialog.js'"), true);
  assert.equal(js.includes('openFeedbackDialog({'), true);
});

test('网页不能通过公开扩展资源加载反馈表单', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const resources = (manifest.web_accessible_resources || []).flatMap((item) => item.resources || []);
  assert.equal(resources.includes('feedback-dialog.js'), false);
  assert.equal(resources.includes('lib/feedback.js'), false);
});

test('打包脚本包含弹窗模块且不再包含独立页', () => {
  const script = read('scripts/package.mjs');
  assert.equal(script.includes("'feedback-dialog.js'"), true);
  assert.equal(script.includes('feedback.html'), false);
});

summary('feedback-test');