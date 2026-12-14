import assert from 'node:assert/strict';
import {
  PROVIDERS,
  buildChatRequest,
  chatEndpoint,
  getProvider,
  migrateModel,
  originPattern,
  validateBaseUrl
} from '../lib/providers.js';
import { test, summary } from './harness.mjs';

console.log('providers');

test('https 地址通过', () => {
  const res = validateBaseUrl('https://api.deepseek.com/v1/');
  assert.equal(res.ok, true);
  assert.equal(res.url, 'https://api.deepseek.com/v1');
});

test('非 http(s) 协议被拒绝', () => {
  assert.equal(validateBaseUrl('ftp://example.com').ok, false);
});

test('非本机地址不允许 http', () => {
  assert.equal(validateBaseUrl('http://api.example.com/v1').ok, false);
});

test('本机地址允许 http', () => {
  assert.equal(validateBaseUrl('http://localhost:11434/v1').ok, true);
  assert.equal(validateBaseUrl('http://127.0.0.1:1234/v1').ok, true);
  // IPv6 的 hostname 在 URL 里带方括号，不能被误判成非本机
  assert.equal(validateBaseUrl('http://[::1]:11434/v1').ok, true);
  assert.equal(validateBaseUrl('http://[::1]:1234/v1').ok, true);
});

test('URL 里带账号密码被拒绝', () => {
  assert.equal(validateBaseUrl('https://user:pass@api.example.com/v1').ok, false);
});

test('空地址被拒绝', () => {
  assert.equal(validateBaseUrl('').ok, false);
});

test('chatEndpoint 自动补路径且不重复', () => {
  assert.equal(chatEndpoint('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(
    chatEndpoint('https://api.deepseek.com/v1/chat/completions'),
    'https://api.deepseek.com/v1/chat/completions'
  );
  assert.equal(chatEndpoint(''), '');
});

test('originPattern 生成不带端口的浏览器权限模式', () => {
  assert.equal(originPattern('http://localhost:11434/v1'), 'http://localhost/*');
  assert.equal(originPattern('not a url'), '');
});

test('buildChatRequest 只有在有 key 时带 Authorization', () => {
  const withKey = buildChatRequest({
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    key: 'sk-test',
    messages: [{ role: 'user', content: 'hi' }]
  });
  assert.equal(withKey.headers.Authorization, 'Bearer sk-test');
  assert.equal(withKey.url, 'https://api.deepseek.com/v1/chat/completions');

  const noKey = buildChatRequest({
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b',
    key: '',
    messages: []
  });
  assert.equal(noKey.headers.Authorization, undefined);
});

test('jsonMode 写入 response_format，默认不写', () => {
  const body = buildChatRequest({
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    key: 'sk-test',
    messages: [],
    jsonMode: true
  }).body;
  assert.deepEqual(body.response_format, { type: 'json_object' });

  const plain = buildChatRequest({
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    key: 'sk-test',
    messages: []
  }).body;
  assert.equal(plain.response_format, undefined);
});

test('gpt-6 使用 max_completion_tokens 并关闭推理', () => {
  const body = buildChatRequest({
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-6-luna',
    key: 'sk-test',
    messages: [],
    maxTokens: 1200
  }).body;
  assert.equal(body.max_completion_tokens, 1200);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.temperature, undefined);
  assert.equal(body.reasoning_effort, 'none');
});

test('Kimi K3 不传 temperature，使用低推理强度', () => {
  const body = buildChatRequest({
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'kimi-k3',
    key: 'sk-test',
    messages: [],
    maxTokens: 900
  }).body;
  assert.equal(body.max_completion_tokens, 900);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.temperature, undefined);
  assert.equal(body.reasoning_effort, 'low');
});

test('OpenRouter 上的 gpt-6 同样按推理模型处理', () => {
  const body = buildChatRequest({
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'openai/gpt-6-luna',
    key: 'sk-test',
    messages: []
  }).body;
  assert.equal(body.max_completion_tokens, 2048);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.temperature, undefined);
  assert.equal(body.reasoning_effort, 'none');
});

test('LM Studio 不再预填不存在的模型名', () => {
  assert.equal(getProvider('lmstudio').defaultModel, '');
  assert.deepEqual(getProvider('lmstudio').models, []);
  assert.ok(getProvider('lmstudio').modelPlaceholder.includes('已加载'));
});

test('缺模型名直接报错', () => {
  assert.throws(() =>
    buildChatRequest({ baseUrl: 'https://api.openai.com/v1', model: '', key: 'k', messages: [] })
  );
});

test('本地翻译是默认项且不需要密钥', () => {
  const local = getProvider('local');
  assert.equal(local.local, true);
  assert.equal(local.requiresKey, false);
  assert.equal(local.baseUrl, '');
  assert.equal(local.defaultModel, 'chrome-builtin');
  assert.equal(PROVIDERS[0].id, 'local');
});

test('提供商表里的地址都能通过校验', () => {
  for (const provider of ['openai', 'deepseek', 'zhipu', 'siliconflow', 'moonshot', 'dashscope', 'mistral', 'groq', 'openrouter']) {
    const p = getProvider(provider);
    assert.equal(validateBaseUrl(p.baseUrl).ok, true, provider);
    assert.ok(p.defaultModel, provider);
  }
});

test('已停用的官方默认模型自动迁移', () => {
  assert.equal(getProvider('deepseek').defaultModel, 'deepseek-flash');
  assert.equal(getProvider('groq').defaultModel, 'openai/gpt-oss-20b');
  assert.equal(getProvider('moonshot').defaultModel, 'kimi-k3');
  assert.equal(getProvider('dashscope').defaultModel, 'qwen3.8-flash');
  assert.equal(getProvider('openai').defaultModel, 'gpt-6-luna');
  assert.equal(getProvider('openrouter').defaultModel, 'openai/gpt-6-luna');
  for (const provider of PROVIDERS) {
    const retired = migrateModel(provider.id, provider.baseUrl, provider.defaultModel);
    assert.equal(retired, provider.defaultModel, provider.id + ' 的默认模型不能是已停用名');
    for (const model of provider.models || []) {
      assert.equal(migrateModel(provider.id, provider.baseUrl, model), model, provider.id + ' 的预设不能是已停用名');
    }
  }
  assert.equal(migrateModel('deepseek', 'https://api.deepseek.com/v1', 'deepseek-chat'), 'deepseek-flash');
  assert.equal(migrateModel('deepseek', 'https://api.deepseek.com', 'deepseek-reasoner'), 'deepseek-flash');
  assert.equal(migrateModel('groq', 'https://api.groq.com/openai/v1', 'llama-3.3-70b-versatile'), 'openai/gpt-oss-120b');
  assert.equal(migrateModel('groq', 'https://api.groq.com/openai/v1', 'llama-3.1-8b-instant'), 'openai/gpt-oss-20b');
  assert.equal(migrateModel('moonshot', 'https://api.moonshot.cn/v1', 'moonshot-v1-8k'), 'kimi-k3');
  assert.equal(migrateModel('moonshot', 'https://api.moonshot.cn/v1', 'moonshot-v1-32k'), 'kimi-k3');
  assert.equal(migrateModel('dashscope', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-turbo'), 'qwen3.8-flash');
  assert.equal(migrateModel('dashscope', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-plus'), 'qwen3.7-plus');
  assert.equal(migrateModel('openai', 'https://api.openai.com/v1', 'gpt-4o-mini'), 'gpt-6-luna');
  assert.equal(migrateModel('openai', 'https://api.openai.com/v1', 'gpt-4.1'), 'gpt-6-luna');
  assert.equal(migrateModel('openrouter', 'https://openrouter.ai/api/v1', 'openai/gpt-4o-mini'), 'openai/gpt-6-luna');
  assert.equal(
    migrateModel('openrouter', 'https://openrouter.ai/api/v1', 'google/gemini-2.0-flash-001'),
    'google/gemini-3.5-flash-lite'
  );
});

test('自定义地址上的同名模型不被动', () => {
  assert.equal(migrateModel('deepseek', 'https://my-proxy.example.com/v1', 'deepseek-chat'), 'deepseek-chat');
  assert.equal(migrateModel('deepseek', 'http://localhost:11434/v1', 'deepseek-chat'), 'deepseek-chat');
  assert.equal(migrateModel('deepseek', 'https://api.deepseek.com/v1', 'deepseek-v4-pro'), 'deepseek-v4-pro');
});


test('拒绝带参数或片段的接口地址以免导出或日志携带凭据', () => {
  assert.equal(validateBaseUrl('https://api.example.org/v1?token=demo').ok, false);
  assert.equal(validateBaseUrl('https://api.example.org/v1#example').ok, false);
});
test('本机模型只接受回环端点，普通云端仍可使用 HTTPS', () => {
  for (const id of ['ollama','lmstudio']) {
    assert.equal(validateBaseUrl('https://example.org/v1',id).ok, false);
    assert.equal(validateBaseUrl('http://127.0.0.1:11434/v1',id).ok, true);
  }
  assert.equal(validateBaseUrl('https://example.org/v1','custom').ok,true);
});

summary('providers-test');