import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, maskKey, normalizeSettings, normalizeSiteHost, normalizeSiteRule, siteOrigin } from '../lib/settings.js';
import { test, summary } from './harness.mjs';

console.log('settings');

test('默认设置使用本地翻译', () => {
  const s = normalizeSettings(DEFAULT_SETTINGS);
  assert.equal(s.provider, 'local');
  assert.equal(s.baseUrl, '');
  assert.equal(s.model, 'chrome-builtin');
  assert.equal(s.masking, true);
  assert.equal(s.floatingBall, true);
  assert.equal(s.concurrency, 2);
});

test('未知提供商回落到本地翻译', () => {
  const s = normalizeSettings({ provider: 'nope' });
  assert.equal(s.provider, 'local');
  assert.equal(s.baseUrl, '');
  assert.equal(s.model, 'chrome-builtin');
});

test('数值被夹到安全范围', () => {
  const s = normalizeSettings({
    maxCharsPerRequest: 999999,
    pageCharBudget: 1,
    concurrency: 99,
    timeoutMs: 1
  });
  assert.equal(s.maxCharsPerRequest, 8000);
  assert.equal(s.pageCharBudget, 5000);
  assert.equal(s.concurrency, 4);
  assert.equal(s.timeoutMs, 5000);
});

test('单页字符上限有默认值且可调大', () => {
  assert.equal(normalizeSettings({}).pageCharBudget, 120000);
  assert.equal(normalizeSettings({ pageCharBudget: 300000 }).pageCharBudget, 300000);
  assert.equal(normalizeSettings({ pageCharBudget: 99999999 }).pageCharBudget, 1000000);
});

test('未知模式与语言回落到默认', () => {
  const s = normalizeSettings({ mode: 'weird', targetLang: 'xx' });
  assert.equal(s.mode, 'bilingual');
  assert.equal(s.targetLang, 'zh-CN');
});

test('网页翻译默认跳过目标语言，旧配置沿用默认，显式关闭后保留', () => {
  assert.equal(DEFAULT_SETTINGS.skipTargetLanguage, true);
  for (const value of [undefined, true, 'false', null, 0]) {
    assert.equal(normalizeSettings({skipTargetLanguage: value}).skipTargetLanguage, true);
  }
  assert.equal(normalizeSettings({skipTargetLanguage: false}).skipTargetLanguage, false);
});

test('旧配置默认侧线和原字号，只接受预设样式与数值字号', () => {
  for (const input of [
    {}, { translationStyle: 'red', translationScale: 101 },
    { translationStyle: ['plain'], translationScale: '130' },
    { translationStyle: null, translationScale: Infinity }
  ]) {
    const settings = normalizeSettings(input);
    assert.equal(settings.translationStyle, 'line');
    assert.equal(settings.translationScale, 100);
  }
});

test('样式和字号可分别调整，与显示模式无关', () => {
  for (const translationStyle of ['line', 'plain', 'underline', 'highlight']) {
    for (const translationScale of [85, 100, 115, 130]) {
      const settings = normalizeSettings({ mode: 'hover', translationStyle, translationScale });
      assert.equal(settings.mode, 'hover');
      assert.equal(settings.translationStyle, translationStyle);
      assert.equal(settings.translationScale, translationScale);
    }
  }
});

test('显式关闭脱敏会被保留', () => {
  assert.equal(normalizeSettings({ masking: false }).masking, false);
});

test('悬浮球默认开启，显式关闭会被保留', () => {
  assert.equal(normalizeSettings({}).floatingBall, true);
  assert.equal(normalizeSettings({ floatingBall: false }).floatingBall, false);
});

test('腾讯 URL 传输默认关闭，只有显式 true 才开启', () => {
  assert.equal(normalizeSettings({}).tencentUrlText, false);
  assert.equal(normalizeSettings({ tencentUrlText: 'true' }).tencentUrlText, false);
  assert.equal(normalizeSettings({ tencentUrlText: true }).tencentUrlText, true);
});

test('非法 Base URL 回落到提供商默认值', () => {
  const s = normalizeSettings({ provider: 'openai', baseUrl: 'javascript:alert(1)' });
  assert.equal(s.baseUrl, 'https://api.openai.com/v1');
});

test('本机地址可以保留', () => {
  const s = normalizeSettings({ provider: 'ollama', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b' });
  assert.equal(s.baseUrl, 'http://localhost:11434/v1');
});

test('密钥只暴露尾 4 位', () => {
  assert.equal(maskKey('sk-1234567890abcdef'), '••••cdef');
  assert.equal(maskKey('short'), '••••');
  assert.equal(maskKey(''), '');
});

test('站点规则过滤非法字段', () => {
  assert.deepEqual(normalizeSiteRule({ auto: true, mode: 'hover', hack: 1 }), { auto: true, mode: 'hover' });
  assert.equal(normalizeSiteRule(null), null);
  assert.deepEqual(normalizeSiteRule({ auto: false }), { auto: false });
});

test('默认模型不是已停用的名称', () => {
  assert.equal(DEFAULT_SETTINGS.model, 'chrome-builtin');
  assert.equal(normalizeSettings({}).model, 'chrome-builtin');
});

test('旧配置里的 deepseek-chat 读出来就是 deepseek-flash', () => {
  const migrated = normalizeSettings({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' });
  assert.equal(migrated.model, 'deepseek-flash');
  const proxy = normalizeSettings({ provider: 'custom', baseUrl: 'https://my-proxy.example.com/v1', model: 'deepseek-chat' });
  assert.equal(proxy.model, 'deepseek-chat');
});

test('其他已停用的默认模型也会迁移', () => {
  assert.equal(
    normalizeSettings({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }).model,
    'gpt-6-luna'
  );
  assert.equal(
    normalizeSettings({ provider: 'moonshot', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' }).model,
    'kimi-k3'
  );
  assert.equal(
    normalizeSettings({
      provider: 'dashscope',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-turbo'
    }).model,
    'qwen3.8-flash'
  );
  assert.equal(
    normalizeSettings({ provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' }).model,
    'openai/gpt-6-luna'
  );
  // 自定义地址上的同名模型保持原样，迁移只作用于官方接口
  assert.equal(
    normalizeSettings({ provider: 'openai', baseUrl: 'https://my-proxy.example.com/v1', model: 'gpt-4o-mini' }).model,
    'gpt-4o-mini'
  );
});

test('LM Studio 允许模型名为空，等用户填写本机模型', () => {
  const s = normalizeSettings({ provider: 'lmstudio', baseUrl: 'http://localhost:1234/v1', model: '' });
  assert.equal(s.provider, 'lmstudio');
  assert.equal(s.model, '');
  assert.equal(s.baseUrl, 'http://localhost:1234/v1');
});

test('站点输入支持域名和完整网址', () => {
  assert.deepEqual(normalizeSiteHost('example.com'), { ok: true, host: 'example.com' });
  assert.deepEqual(normalizeSiteHost('https://Example.COM/path?x=1#y'), { ok: true, host: 'example.com' });
  assert.deepEqual(normalizeSiteHost('http://www.example.com:8080/a'), { ok: true, host: 'www.example.com' });
  assert.deepEqual(normalizeSiteHost('localhost:3000'), { ok: true, host: 'localhost' });
});

test('站点输入拒绝空值、通配符和非 http(s)', () => {
  assert.equal(normalizeSiteHost('').ok, false);
  assert.equal(normalizeSiteHost('*.example.com').ok, false);
  assert.equal(normalizeSiteHost('ftp://example.com').ok, false);
  assert.equal(normalizeSiteHost('chrome://extensions').ok, false);
  assert.equal(normalizeSiteHost('exa mple.com').ok, false);
});

test('站点输入拒绝非法标签和账号密码', () => {
  assert.equal(normalizeSiteHost('-example.com').ok, false);
  assert.equal(normalizeSiteHost('example..com').ok, false);
  assert.equal(normalizeSiteHost('https://user:pass@example.com').ok, false);
  assert.equal(normalizeSiteHost('a'.repeat(64) + '.com').ok, false);
});

test('站点来源只解析主机部分，查询参数和锚点不能改变授权', () => {
  assert.equal(siteOrigin('example.org:8443/docs?next=https://a.example'), 'https://example.org:8443');
  assert.equal(siteOrigin('//Example.org./'), 'https://example.org');
  assert.equal(siteOrigin('https://example.org/?search=*'), 'https://example.org');
  assert.equal(siteOrigin('https://*.example.org/'), '');
});

summary('settings-test');
