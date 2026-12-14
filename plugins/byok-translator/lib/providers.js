/* 翻译引擎配置、接口校验与 OpenAI 兼容请求构造。 */

export const PROVIDERS = [
  {
    id: 'local',
    label: '本地翻译（Chrome 内置）',
    baseUrl: '',
    defaultModel: 'chrome-builtin',
    modelPlaceholder: 'Chrome 内置，无需填写',
    models: ['chrome-builtin'],
    requiresKey: false,
    local: true,
    jsonMode: false,
    keyUrl: ''
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-flash',
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    requiresKey: true,
    jsonMode: true,
    keyUrl: 'https://platform.deepseek.com/api_keys'
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-6-luna',
    models: ['gpt-6-luna', 'gpt-6-sol'],
    requiresKey: true,
    jsonMode: true,
    keyUrl: 'https://platform.openai.com/api-keys'
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    models: ['glm-4-flash', 'glm-4-air', 'glm-4-plus'],
    requiresKey: true,
    jsonMode: true,
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys'
  },
  {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
    models: [
      'Qwen/Qwen2.5-7B-Instruct',
      'Qwen/Qwen2.5-14B-Instruct',
      'deepseek-ai/DeepSeek-V3'
    ],
    requiresKey: true,
    jsonMode: true,
    keyUrl: 'https://cloud.siliconflow.cn/account/ak'
  },
  {
    id: 'moonshot',
    label: 'Moonshot Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k3',
    models: ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'],
    requiresKey: true,
    jsonMode: false,
    keyUrl: 'https://platform.moonshot.cn/console/api-keys'
  },
  {
    id: 'dashscope',
    label: '阿里云百炼（通义）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen3.8-flash',
    models: ['qwen3.8-flash', 'qwen3.7-plus', 'qwen4-max'],
    requiresKey: true,
    jsonMode: true,
    keyUrl: 'https://bailian.console.aliyun.com/?tab=model#/api-key'
  },
  {
    id: 'mistral',
    label: 'Mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    defaultModel: 'mistral-small-latest',
    models: ['mistral-small-latest', 'mistral-large-latest'],
    requiresKey: true,
    jsonMode: true,
    keyUrl: 'https://console.mistral.ai/api-keys/'
  },
  {
    id: 'groq',
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'openai/gpt-oss-20b',
    models: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
    requiresKey: true,
    jsonMode: true,
    keyUrl: 'https://console.groq.com/keys'
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-6-luna',
    models: ['openai/gpt-6-luna', 'openai/gpt-6-sol', 'google/gemini-3.5-flash-lite'],
    requiresKey: true,
    jsonMode: false,
    keyUrl: 'https://openrouter.ai/keys'
  },
  {
    id: 'ollama',
    label: 'Ollama（本机）',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen2.5:7b',
    models: ['qwen2.5:7b', 'qwen2.5:14b', 'llama3.1:8b'],
    requiresKey: false,
    jsonMode: false,
    keyUrl: ''
  },
  {
    id: 'lmstudio',
    label: 'LM Studio（本机）',
    baseUrl: 'http://localhost:1234/v1',
    defaultModel: '',
    modelPlaceholder: '填写 LM Studio 已加载的模型 ID',
    models: [],
    requiresKey: false,
    jsonMode: false,
    keyUrl: ''
  },
  {
    id: 'custom',
    label: '自定义 OpenAI 兼容接口',
    baseUrl: '',
    defaultModel: '',
    models: [],
    requiresKey: true,
    jsonMode: false,
    custom: true,
    keyUrl: ''
  },
  {
    id: 'bing',
    label: 'Bing 翻译（免 Key）',
    baseUrl: 'https://edge.microsoft.com/translate/translatetext',
    defaultModel: 'standard',
    models: [],
    requiresKey: false,
    classic: true,
    noKey: true,
    credentialMode: 'none',
    keyLabel: '免 Key',
    keyPlaceholder: '免 Key，无需填写',
    jsonMode: false,
    keyUrl: 'https://www.bing.com/translator'
  },
  {
    id: 'tencent',
    label: '腾讯交互翻译（免 Key）',
    baseUrl: 'https://wxapp.translator.qq.com/api/translate',
    defaultModel: 'standard',
    models: [],
    requiresKey: false,
    classic: true,
    noKey: true,
    credentialMode: 'none',
    keyLabel: '免 Key',
    keyPlaceholder: '免 Key，无需填写',
    jsonMode: false,
    keyUrl: 'https://transmart.qq.com/'
  },
  {
    id: 'volcengine',
    label: '火山翻译（免 Key）',
    baseUrl: 'https://translate.volcengine.com/crx/translate/v1/',
    defaultModel: 'standard',
    models: [],
    requiresKey: false,
    classic: true,
    noKey: true,
    credentialMode: 'none',
    keyLabel: '免 Key',
    keyPlaceholder: '免 Key，无需填写',
    jsonMode: false,
    keyUrl: 'https://translate.volcengine.com/'
  }
];

/* 只迁移与预设接口同源的模型名。其他地址可能仍支持旧模型。 */
const RETIRED_MODELS = {
  deepseek: {
    'deepseek-chat': 'deepseek-flash',
    'deepseek-reasoner': 'deepseek-flash'
  },
  groq: {
    'llama-3.1-8b-instant': 'openai/gpt-oss-20b',
    'llama-3.3-70b-versatile': 'openai/gpt-oss-120b'
  },
  moonshot: {
    'moonshot-v1-8k': 'kimi-k3',
    'moonshot-v1-32k': 'kimi-k3',
    'moonshot-v1-128k': 'kimi-k3',
    'moonshot-v1-auto': 'kimi-k3'
  },
  dashscope: {
    'qwen-turbo': 'qwen3.8-flash',
    'qwen-plus': 'qwen3.7-plus',
    'qwen-max': 'qwen4-max'
  },
  openai: {
    'gpt-4o-mini': 'gpt-6-luna',
    'gpt-4o': 'gpt-6-luna',
    'gpt-4.1-mini': 'gpt-6-luna',
    'gpt-4.1': 'gpt-6-luna'
  },
  openrouter: {
    'openai/gpt-4o-mini': 'openai/gpt-6-luna',
    'openai/gpt-4o': 'openai/gpt-6-luna',
    'openai/gpt-4.1-mini': 'openai/gpt-6-luna',
    'openai/gpt-4.1': 'openai/gpt-6-luna',
    'google/gemini-2.0-flash-001': 'google/gemini-3.5-flash-lite'
  }
};

export function migrateModel(providerId, baseUrl, model) {
  const table = RETIRED_MODELS[providerId];
  if (!table || !table[model]) return model;
  const provider = getProvider(providerId);
  try {
    if (new URL(baseUrl).origin !== new URL(provider.baseUrl).origin) return model;
  } catch {
    return model;
  }
  return table[model];
}

export function getProvider(id) {
  return PROVIDERS.find((p) => p.id === id) || PROVIDERS[0];
}

/** 去掉首尾空白和末尾斜杠。 */
export function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/** 远程接口要求 HTTPS。本机模型预设只允许回环地址。 */
export function validateBaseUrl(raw, providerId) {
  const text = String(raw || '').trim();
  if (!text) return { ok: false, error: '请填写接口地址，例如 https://api.deepseek.com/v1' };
  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: '接口地址格式有误' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, error: '接口地址仅支持 HTTP 和 HTTPS' };
  }
  // 比较前去掉 IPv6 地址的方括号。
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const local =
    ['localhost', '127.0.0.1', '::1'].includes(hostname) || hostname.endsWith('.localhost');
  if ((providerId === 'ollama' || providerId === 'lmstudio') && !local) {
    return { ok: false, error: '本机模型只支持回环地址，如 localhost。远程服务请选自定义接口。' };
  }
  if (url.href.includes('?') || url.href.includes('#')) {
    return { ok: false, error: '请移除接口地址中的查询参数和锚点，密钥请单独填写。' };
  }
  if (url.protocol === 'http:' && !local) {
    return { ok: false, error: '远程接口必须使用 HTTPS' };
  }
  if (url.username || url.password) {
    return { ok: false, error: '接口地址不能包含账号或密码，密钥请单独填写' };
  }
  return { ok: true, url: normalizeBaseUrl(url.href) };
}

/** 按需补全 /chat/completions。 */
export function chatEndpoint(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return '';
  if (/\/chat\/completions$/i.test(base)) return base;
  return base + '/chat/completions';
}

/** Chrome 主机权限模式不含端口。 */
export function originPattern(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname}/*`;
  } catch {
    return '';
  }
}

export function buildChatRequest({ baseUrl, model, key, messages, maxTokens = 2048, jsonMode = false }) {
  const url = chatEndpoint(baseUrl);
  if (!url) throw new Error('接口地址为空');
  if (!model) throw new Error('模型名称为空');

  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;

  const name = String(model).toLowerCase();
  // 不同模型使用不同的输出上限和采样参数。
  const gpt6 = /^(?:openai\/)?gpt-6(?:[.-]|$)/.test(name);
  const openaiReasoning = /^(?:openai\/)?(?:gpt-[5-9](?:[.-]|$)|o[1-9](?:-|$))/.test(name);
  const kimiK3 = /^kimi-k3(?:[.-]|$)/.test(name);

  const body = { model, messages, stream: false };
  if (gpt6) {
    body.max_completion_tokens = maxTokens;
    // 关闭推理，为译文保留输出额度。
    body.reasoning_effort = 'none';
  } else if (openaiReasoning) {
    body.max_completion_tokens = maxTokens;
  } else if (kimiK3) {
    body.max_completion_tokens = maxTokens;
    // 降低推理强度，缩短整页翻译的等待时间。
    body.reasoning_effort = 'low';
  } else {
    body.temperature = 0.2;
    body.max_tokens = maxTokens;
  }
  if (jsonMode) body.response_format = { type: 'json_object' };

  return { url, headers, body };
}