/* 默认设置、旧配置迁移、密钥掩码和自动翻译规则。 */

import { getProvider, migrateModel, validateBaseUrl } from './providers.js';

export const TARGET_LANGS = [
  { code: 'zh-CN', label: '简体中文' },
  { code: 'zh-TW', label: '繁體中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'es', label: 'Español' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'ru', label: 'Русский' },
  { code: 'pt', label: 'Português' },
  { code: 'ar', label: 'العربية' }
];

export const MODES = [
  { id: 'bilingual', label: '对照' },
  { id: 'translation', label: '仅译文' },
  { id: 'hover', label: '悬停' }
];

export const TRANSLATION_STYLES = [
  { id: 'line', label: '侧线' },
  { id: 'plain', label: '简洁' },
  { id: 'underline', label: '下划线' },
  { id: 'highlight', label: '高亮' }
];

export const TRANSLATION_SCALES = [85, 100, 115, 130];

export const DEFAULT_SETTINGS = {
  version: 1,
  provider: 'local',
  baseUrl: '',
  model: 'chrome-builtin',
  targetLang: 'zh-CN',
  skipTargetLanguage: true,
  mode: 'bilingual',
  translationStyle: 'line',
  translationScale: 100,
  masking: true,
  /* 腾讯通过 URL 发送正文，需单独授权。 */
  tencentUrlText: false,
  onlineDictionary: false,
  remoteContext: false,
  residentAccess: false,
  floatingBall: true,
  maxCharsPerRequest: 1800,
  pageCharBudget: 120000,
  concurrency: 2,
  timeoutMs: 45000,
  keyScope: 'local',
  debug: false
};

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeSettings(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  // 将已移除的传统引擎配置迁移到 Bing。
  const legacyClassic = {
    mymemory: 'bing',
    google: 'bing',
    baidu: 'bing',
    youdao: 'bing'
  };
  const requestedProvider = legacyClassic[src.provider] || src.provider || DEFAULT_SETTINGS.provider;
  const provider = getProvider(requestedProvider);
  // Chrome 内置翻译忽略旧配置中的接口地址。
  const baseUrl = provider.local
    ? { ok: true, url: '' }
    : provider.classic
      ? { ok: true, url: provider.baseUrl }
      : validateBaseUrl(src.baseUrl || provider.baseUrl, provider.id);
  // 本机模型地址无效或旧地址含参数、锚点时，改用 Chrome 内置翻译。
  if (!baseUrl.ok && (provider.id === 'ollama' || provider.id === 'lmstudio' || /[?#]/.test(src.baseUrl || ''))) {
    return normalizeSettings({ ...src, provider: 'local', baseUrl: '', model: 'chrome-builtin' });
  }
  // 传统引擎使用固定占位名，AI 引擎按接口来源迁移旧模型名。
  const model = provider.classic
    ? provider.defaultModel
    : migrateModel(
        provider.id,
        baseUrl.ok ? baseUrl.url : provider.baseUrl,
        String(src.model || provider.defaultModel || '').trim()
      );
  const targetLang = TARGET_LANGS.some((l) => l.code === src.targetLang)
    ? src.targetLang
    : DEFAULT_SETTINGS.targetLang;
  const mode = MODES.some((m) => m.id === src.mode) ? src.mode : DEFAULT_SETTINGS.mode;

  return {
    version: 1,
    provider: provider.id,
    baseUrl: baseUrl.ok ? baseUrl.url : provider.baseUrl,
    model: model.slice(0, 120),
    targetLang,
    skipTargetLanguage: src.skipTargetLanguage !== false,
    mode,
    translationStyle: TRANSLATION_STYLES.some((style) => style.id === src.translationStyle)
      ? src.translationStyle : DEFAULT_SETTINGS.translationStyle,
    translationScale: TRANSLATION_SCALES.includes(src.translationScale)
      ? src.translationScale : DEFAULT_SETTINGS.translationScale,
    masking: src.masking !== false,
    tencentUrlText: src.tencentUrlText === true,
    onlineDictionary: src.onlineDictionary === true,
    remoteContext: src.remoteContext === true,
    residentAccess: src.residentAccess === true,
    floatingBall: src.floatingBall !== false,
    maxCharsPerRequest: clampInt(src.maxCharsPerRequest, 400, 8000, DEFAULT_SETTINGS.maxCharsPerRequest),
    pageCharBudget: clampInt(src.pageCharBudget, 5000, 1000000, DEFAULT_SETTINGS.pageCharBudget),
    concurrency: clampInt(src.concurrency, 1, 4, DEFAULT_SETTINGS.concurrency),
    timeoutMs: clampInt(src.timeoutMs, 5000, 120000, DEFAULT_SETTINGS.timeoutMs),
    keyScope: src.keyScope === 'session' ? 'session' : 'local',
    debug: src.debug === true
  };
}

/** 已保存的密钥最多显示末 4 位，短密钥全部隐藏。 */
export function maskKey(key) {
  const text = String(key || '');
  if (!text) return '';
  // 旧版 JSON 凭证分别隐藏 ID 和密钥。
  if (text.startsWith('{')) {
    try {
      const value = JSON.parse(text);
      if (value && typeof value === 'object') {
        const id = String(value.id || value.appid || '');
        const secret = String(value.secret || '');
        if (id || secret) {
          return `ID ${maskKey(id)} / 密钥 ${maskKey(secret)}`;
        }
      }
    } catch {
      /* 解析失败时按普通密钥处理。 */
    }
  }
  if (text.length <= 8) return '••••';
  return '••••' + text.slice(-4);
}

export function langLabel(code) {
  const hit = TARGET_LANGS.find((l) => l.code === code);
  return hit ? hit.label : code;
}

export const ALL_SITES = ['https://*/*', 'http://*/*'];

/** 只保留站点的协议、主机和端口。 */
export function siteOrigin(raw) {
  let text = String(raw || '').trim();
  if (text.startsWith('//')) text = 'https:' + text;
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = 'https://' + text;
  try {
    const url = new URL(text);
    if (url.username || url.password) return '';
    const parsed = normalizeSiteHost(url.origin);
    if (!parsed.ok) return '';
    url.hostname = parsed.host;
    return url.origin;
  } catch { return ''; }
}

export function createSiteRule(pageUrl, settings) {
  return {
    auto: true,
    origin: siteOrigin(pageUrl),
    provider: settings.provider,
    baseUrl: settings.baseUrl
  };
}

/** 绑定只保留已确认的接收方和模型。无效配置不能被普通设置的迁移、默认值替换。 */
export function normalizeEnginePolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return null;
  const { mode, provider, baseUrl, model } = policy;
  if (mode === 'inherit' || mode === 'local') return { mode };
  const engine = getProvider(provider);
  if (mode !== 'bound' || engine.id !== provider || engine.local ||
      typeof baseUrl !== 'string' || typeof model !== 'string' || !model ||
      model.length > 120 || model.trim() !== model) return null;
  if (engine.classic) {
    if (baseUrl !== engine.baseUrl || model !== engine.defaultModel) return null;
  } else if (validateBaseUrl(baseUrl, provider).url !== baseUrl ||
      migrateModel(provider, baseUrl, model) !== model) return null;
  return { mode, provider, baseUrl, model };
}

/** 切换全局引擎不改变本站绑定。同一服务更换接口时必须重新确认。 */
export function resolveSiteEngine(settings, policy) {
  const choice = normalizeEnginePolicy(policy);
  if (!choice || !settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  if (choice.mode === 'inherit') return normalizeSettings(settings);
  if (choice.mode === 'local') {
    return normalizeSettings({
      ...settings, provider: 'local', baseUrl: '', model: DEFAULT_SETTINGS.model,
      onlineDictionary: false, remoteContext: false, tencentUrlText: false
    });
  }
  const { provider, baseUrl, model } = choice;
  if (settings.provider === provider && settings.baseUrl !== baseUrl) return null;
  if (provider === 'tencent' && settings.tencentUrlText !== true) return null;
  return normalizeSettings({ ...settings, provider, baseUrl, model });
}

export function allowsAuto(rule, pageUrl, settings) {
  if (!rule?.auto) return false;
  // 旧规则未指定接收方，只允许 Chrome 内置翻译。
  if (!rule.provider) return settings.provider === 'local';
  return rule.origin === siteOrigin(pageUrl) && rule.provider === settings.provider &&
    rule.baseUrl === settings.baseUrl &&
    (settings.provider !== 'tencent' || settings.tencentUrlText === true);
}

/** 新规则须完整匹配来源、引擎及接口地址，缺少任一字段即失效。 */
export function normalizeSiteRule(rule) {
  if (!rule || typeof rule !== 'object') return null;
  const out = { auto: rule.auto === true };
  if (out.auto && ('provider' in rule || 'origin' in rule || 'baseUrl' in rule)) {
    const provider = getProvider(rule.provider);
    const origin = siteOrigin(rule.origin);
    if (provider.id !== rule.provider || !origin || origin !== rule.origin) return null;
    if (provider.local || provider.classic) {
      if (rule.baseUrl !== provider.baseUrl) return null;
    } else if (!validateBaseUrl(rule.baseUrl, provider.id).ok) return null;
    Object.assign(out, { origin, provider: provider.id, baseUrl: rule.baseUrl });
  }
  if (MODES.some((m) => m.id === rule.mode)) out.mode = rule.mode;
  if (TARGET_LANGS.some((l) => l.code === rule.targetLang)) out.targetLang = rule.targetLang;
  return out;
}

export function hostFromUrl(raw) {
  try {
    return new URL(raw).hostname;
  } catch {
    return '';
  }
}

/** 用主机名索引站点规则。协议和端口由 siteOrigin 单独保留。 */
export function normalizeSiteHost(raw) {
  let value = String(raw == null ? '' : raw).trim();
  if (!value) return { ok: false, error: '请填写站点域名，例如 example.com' };
  if (/\s/.test(value)) return { ok: false, error: '域名不能包含空格' };
  if (value.includes('*')) return { ok: false, error: '请填写完整域名，不支持通配符' };

  if (value.startsWith('//')) value = 'https:' + value;
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = 'https://' + value;

  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: '域名格式有误，请按 example.com 的格式填写' };
  }
  if (!/^https?:$/.test(url.protocol)) return { ok: false, error: '只支持 HTTP 和 HTTPS 网站' };
  if (url.username || url.password) return { ok: false, error: '网址不能包含账号或密码' };

  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host.length > 253) return { ok: false, error: '域名长度应为 1 至 253 个字符' };
  const labels = host.split('.');
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return { ok: false, error: '域名格式有误，请按 example.com 的格式填写' };
  }
  return { ok: true, host };
}

export function isInjectableUrl(raw) {
  return /^https?:/i.test(String(raw || ''));
}
