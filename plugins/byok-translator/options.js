/* BYOK翻译 · 设置页 */

import { getProvider, originPattern, validateBaseUrl } from './lib/providers.js';
import {
  ALL_SITES, DEFAULT_SETTINGS, TARGET_LANGS, TRANSLATION_SCALES, TRANSLATION_STYLES,
  createSiteRule, normalizeSiteHost
} from './lib/settings.js';
import { openFeedbackDialog } from './feedback-dialog.js';
import { initGlossary } from './lib/glossary-ui.js';
import {
  DEBUG_BYTE_BUDGET,
  buildDebugExportFilename,
  debugLogBytes,
  formatDebugExport,
  formatDebugLog,
  formatDebugPayload,
  formatDebugTime
} from './lib/debug.js';

const $ = (sel) => document.querySelector(sel);

const ui = {
  provider: $('#provider'),
  baseUrl: $('#baseUrl'),
  model: $('#model'),
  modelList: $('#modelList'),
  apiKey: $('#apiKey'),
  toggleKey: $('#toggleKey'),
  saveKey: $('#saveKey'),
  keyHint: $('#keyHint'),
  testBtn: $('#testBtn'),
  testResult: $('#testResult'),
  providerDoc: $('#providerDoc'),
  modeButtons: [...document.querySelectorAll('.segment[data-mode]')],
  keyLabel: $('#keyLabel'),
  baseUrlBlock: $('#baseUrlBlock'),
  baseUrlHint: $('#baseUrlHint'),
  modelBlock: $('#modelBlock'),
  credentialBlock: $('#credentialBlock'),
  scopeField: $('#scopeField'),
  secretField: $('#secretField'),
  secretLabel: $('#secretLabel'),
  secretKey: $('#secretKey'),
  toggleSecret: $('#toggleSecret'),
  targetLang: $('#targetLang'),
  skipTargetLanguage: $('#skipTargetLanguage'),
  skipResult: $('#skipResult'),
  mode: $('#mode'),
  styleResult: $('#styleResult'),
  maxChars: $('#maxChars'),
  pageCharBudget: $('#pageCharBudget'),
  concurrency: $('#concurrency'),
  masking: $('#masking'),
  onlineDictionary: $('#onlineDictionary'),
  remoteContext: $('#remoteContext'),
  privacyResult: $('#privacyResult'),
  residentAccess: $('#residentAccess'),
  accessResult: $('#accessResult'),
  tencentUrlText: $('#tencentUrlText'),
  floatingBall: $('#floatingBall'),
  modeHint: $('#modeHint'),
  siteList: $('#siteList'),
  siteMeta: $('#siteMeta'),
  addSiteBtn: $('#addSiteBtn'),
  siteDialog: $('#siteDialog'),
  siteForm: $('#siteForm'),
  siteInput: $('#siteInput'),
  siteError: $('#siteError'),
  siteSubmit: $('#siteSubmit'),
  siteCancel: $('#siteCancel'),
  siteClose: $('#siteClose'),
  exportBtn: $('#exportBtn'),
  feedbackBtn: $('#feedbackBtn'),
  debugMode: $('#debugMode'),
  debugState: $('#debugState'),
  debugMeta: $('#debugMeta'),
  debugRefresh: $('#debugRefresh'),
  debugExport: $('#debugExport'),
  debugCopy: $('#debugCopy'),
  debugClear: $('#debugClear'),
  debugLog: $('#debugLog'),
  clearMemory: $('#clearMemory'),
  memoryResult: $('#memoryResult'),
  clearBtn: $('#clearBtn'),
  version: $('#version')
};

let state = null;
let glossary;
let filling = false;
let saveTimer = 0;
let savedEngine;
let savingEngine = false;
let engineWrites = Promise.resolve();
let translationMode = 'ai';
let debugEntries = [];
let debugIncomplete = false;
let debugBudget = DEBUG_BYTE_BUDGET;
const modeMemory = { ai: '', classic: 'bing' };
// 接口跨源时清空尚未保存的密钥。
let keyDraftOrigin = '';

function currentOrigin() {
  const check = validateBaseUrl(ui.baseUrl.value, ui.provider.value);
  if (!check.ok) return '';
  try {
    return new URL(check.url).origin;
  } catch {
    return '';
  }
}

function translatorLang(code) {
  const tag = String(code || '').toLowerCase();
  if (/^zh-(tw|hk|mo)/.test(tag)) return 'zh-Hant';
  if (/^zh/.test(tag)) return 'zh';
  return tag.split('-')[0] || 'en';
}

function setModeButtons() {
  for (const button of ui.modeButtons) {
    const on = button.dataset.mode === translationMode;
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
  }
}

function renderModeHint() {
  if (!ui.modeHint) return;
  ui.modeHint.textContent = translationMode === 'classic'
    ? 'Bing、腾讯和火山无需密钥。所选服务会收到原文。'
    : '可选 Chrome 内置翻译、本机模型或云端模型。';
}

function providersForMode() {
  if (!state) return [];
  return state.providers.filter((provider) =>
    translationMode === 'classic' ? !!provider.classic : !provider.classic
  );
}

function defaultProviderId() {
  return translationMode === 'classic' ? 'bing' : 'local';
}

function renderProviderOptions(selectedId) {
  if (!state) return;
  const list = providersForMode();
  ui.provider.innerHTML = '';
  for (const provider of list) {
    const option = document.createElement('option');
    option.value = provider.id;
    option.textContent = provider.label;
    ui.provider.appendChild(option);
  }
  const fallback = list.some((provider) => provider.id === defaultProviderId())
    ? defaultProviderId()
    : (list[0] && list[0].id) || '';
  ui.provider.value = list.some((provider) => provider.id === selectedId) ? selectedId : fallback;
}

function syncProviderFields() {
  const provider = getProvider(ui.provider.value);
  const local = !!provider.local;
  const classic = !!provider.classic;
  const fixed = local || classic;
  ui.baseUrl.disabled = fixed;
  ui.model.disabled = fixed;
  const noKey = classic && !provider.requiresKey;
  ui.apiKey.disabled = local || noKey;
  ui.saveKey.disabled = local || noKey;
  ui.secretKey.disabled = local || noKey || provider.credentialMode !== 'pair';
  ui.secretField.hidden = provider.credentialMode !== 'pair';
  ui.baseUrlBlock.hidden = local;
  ui.modelBlock.hidden = local || classic;
  ui.credentialBlock.hidden = local || noKey;
  ui.scopeField.hidden = local || noKey;
  ui.testBtn.textContent = local ? '检查本地翻译' : noKey ? '测试翻译' : '测试连接';
  ui.baseUrlHint.textContent = classic
    ? '传统翻译使用固定地址。'
    : '接口需兼容 OpenAI Chat Completions。扩展自动补全 /chat/completions。';
  ui.keyLabel.textContent = provider.keyLabel || 'API Key';
  ui.secretLabel.textContent = provider.secretLabel || '密钥';
  ui.apiKey.placeholder = provider.keyPlaceholder || '粘贴 API Key';
  ui.secretKey.placeholder = provider.secretPlaceholder || '粘贴应用密钥';
  ui.baseUrl.placeholder = local
    ? 'Chrome 内置，无需地址'
    : classic
      ? '固定地址'
      : 'https://api.example.com/v1';
  if (local) {
    ui.baseUrl.value = '';
    ui.model.value = provider.defaultModel;
  }
  if (classic) {
    ui.baseUrl.value = provider.baseUrl;
    ui.model.value = provider.defaultModel;
  }
}

function draftKey(provider = getProvider(ui.provider.value)) {
  if (provider.noKey) return '';
  const id = ui.apiKey.value.trim();
  if (provider.credentialMode !== 'pair') return id;
  const secret = ui.secretKey.value.trim();
  return id && secret ? JSON.stringify({ id, secret }) : '';
}

// 申请权限或保存期间若表单改变，取消旧操作。
let formRevision = 0;
for (const field of [ui.apiKey, ui.secretKey, ui.baseUrl, ui.model]) {
  field.addEventListener('input', () => { formRevision++; });
}

function connectionSnapshot(provider, url) {
  const revision = formRevision;
  const key = draftKey(provider);
  const model = ui.model.value.trim();
  const scope = scopeValue();
  const unchanged = () => revision === formRevision && provider.id === ui.provider.value &&
    url === (provider.classic ? ui.baseUrl.value : validateBaseUrl(ui.baseUrl.value, provider.id).url) &&
    key === draftKey(provider) && model === ui.model.value.trim() && scope === scopeValue();
  return { provider: provider.id, baseUrl: url, key, model, scope, unchanged };
}

async function chooseProvider(nextId, options = {}) {
  if (!state) return;
  const next = getProvider(nextId);
  const prev = getProvider((state.settings && state.settings.provider) || '');
  modeMemory[translationMode] = next.id;
  formRevision++;
  if (prev.id !== next.id || ui.apiKey.value) {
    ui.apiKey.value = '';
    ui.apiKey.type = 'password';
    keyDraftOrigin = '';
    ui.toggleKey.textContent = '显示';
    ui.secretKey.value = '';
    ui.secretKey.type = 'password';
    ui.toggleSecret.textContent = '显示';
  }

  // 切换引擎时重置接口地址和模型。
  if (next.local) {
    ui.baseUrl.value = '';
    ui.model.value = next.defaultModel;
  } else if (next.classic) {
    ui.baseUrl.value = next.baseUrl;
    ui.model.value = next.defaultModel;
  } else if (next.id === 'custom') {
    if (prev.id !== 'custom') {
      ui.baseUrl.value = '';
      ui.model.value = '';
    }
  } else {
    ui.baseUrl.value = next.baseUrl;
    ui.model.value = next.defaultModel;
  }

  syncProviderFields();
  updateModelList();
  renderProviderDoc();
  renderKeyHint();
  guardDraftKey();
  setTest('', null);
  if (options.persist !== false) {
    const saved = await persistEngine();
    if (saved) renderKeyHint();
  }
}

async function switchMode(nextMode) {
  if (!state || nextMode === translationMode) return;
  translationMode = nextMode;
  setModeButtons();
  renderModeHint();
  const target = modeMemory[nextMode] || defaultProviderId();
  renderProviderOptions(target);
  await chooseProvider(ui.provider.value);
}

function guardDraftKey() {
  const key = ui.apiKey.value.trim();
  if (!key) {
    keyDraftOrigin = '';
    return;
  }
  const now = currentOrigin();
  if (!keyDraftOrigin) {
    keyDraftOrigin = now;
    return;
  }
  if (now && keyDraftOrigin !== now) {
    ui.apiKey.value = '';
    keyDraftOrigin = '';
    setHint(ui.keyHint, '接口已变更。未保存的密钥已清空，请重新粘贴。', 'err');
  }
}

function send(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, code: 'DISCONNECTED', error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, code: 'EMPTY', error: '后台没有响应' });
    });
  });
}

async function loadState() {
  const res = await send({ type: 'byok:get-state' });
  if (res.ok) state = res;
  return res;
}

function scopeValue() {
  const checked = document.querySelector('input[name="keyScope"]:checked');
  return checked ? checked.value : 'local';
}

function setHint(el, text, kind) {
  el.textContent = text;
  el.className = 'hint' + (kind ? ' ' + kind : '');
}

function setTest(text, kind) {
  ui.testResult.textContent = text;
  ui.testResult.className = 'test-result' + (kind ? ' ' + kind : '');
}

// 预览和网页共用 content.css。单独保存当前选项，不提交编辑中的接口或密钥。
function appearanceField(name, attribute, choices) {
  const group = document.getElementById(name);
  const radios = new Map();
  let pending = null;

  function preview(value) {
    radios.get(value).checked = true;
    document.documentElement.setAttribute(attribute, value);
  }

  for (const { id, label } of choices) {
    const item = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'radio';
    input.disabled = true;
    input.name = name;
    input.value = id;
    const text = document.createElement('span');
    text.className = 'segment';
    text.textContent = label;
    item.append(input, text);
    group.append(item);
    radios.set(id, input);
    input.addEventListener('change', async () => {
      preview(id);
      setHint(ui.styleResult, '');
      const request = send({ type: 'byok:save-settings', patch: { [name]: id } });
      pending = request;
      const result = await request;
      if (pending !== request) return;
      pending = null;
      if (result.ok) state.settings[name] = result.settings[name];
      else {
        preview(state.settings[name]);
        setHint(ui.styleResult, result.error || '保存失败，请重试。', 'err');
      }
    });
  }

  return (value) => {
    state.settings[name] = radios.has(value) ? value : DEFAULT_SETTINGS[name];
    for (const input of radios.values()) input.disabled = false;
    // 落盘通知早于保存回调时，允许后续弹窗操作立即更新预览。
    if (value == null || radios.get(state.settings[name]).checked) pending = null;
    if (!pending) preview(state.settings[name]);
  };
}

const appearance = {
  translationStyle: appearanceField('translationStyle', 'data-byok-style', TRANSLATION_STYLES),
  translationScale: appearanceField('translationScale', 'data-byok-scale',
    TRANSLATION_SCALES.map(id => ({ id, label: id + '%' })))
};

function fillForm() {
  if (!state) return;
  filling = true;
  const s = state.settings;
  savedEngine = engineSnapshot(s);

  const activeProvider = getProvider(s.provider);
  translationMode = activeProvider.classic ? 'classic' : 'ai';
  if (activeProvider.classic) {
    modeMemory.classic = activeProvider.id;
    if (!modeMemory.ai) modeMemory.ai = 'local';
  } else {
    modeMemory.ai = activeProvider.id;
    if (!modeMemory.classic) modeMemory.classic = 'bing';
  }
  setModeButtons();
  renderModeHint();
  renderProviderOptions(s.provider);

  ui.targetLang.innerHTML = '';
  for (const lang of TARGET_LANGS) {
    const option = document.createElement('option');
    option.value = lang.code;
    option.textContent = lang.label;
    ui.targetLang.appendChild(option);
  }

  ui.baseUrl.value = activeProvider.local ? '' : s.baseUrl;
  ui.model.value = s.model;
  ui.secretKey.value = '';
  ui.targetLang.value = s.targetLang;
  ui.skipTargetLanguage.checked = s.skipTargetLanguage !== false;
  ui.skipTargetLanguage.disabled = false;
  setHint(ui.skipResult, '');
  ui.mode.value = s.mode;
  for (const [name, update] of Object.entries(appearance)) update(s[name]);
  setHint(ui.styleResult, '');
  ui.maxChars.value = s.maxCharsPerRequest;
  ui.pageCharBudget.value = s.pageCharBudget;
  ui.concurrency.value = s.concurrency;
  ui.apiKey.value = '';
  keyDraftOrigin = '';
  ui.masking.checked = !!s.masking;
  ui.onlineDictionary.checked = s.onlineDictionary;
  ui.remoteContext.checked = s.remoteContext;
  ui.residentAccess.checked = s.residentAccess;
  ui.tencentUrlText.checked = s.tencentUrlText === true;
  ui.floatingBall.checked = s.floatingBall !== false;
  ui.debugMode.checked = s.debug === true;
  syncProviderFields();

  const scope = state.keys.hasKey && state.keys.scope !== 'none' ? state.keys.scope : s.keyScope;
  const radio = document.querySelector(`input[name="keyScope"][value="${scope}"]`);
  if (radio) radio.checked = true;

  updateModelList();
  renderKeyHint();
  renderProviderDoc();
  renderSites();
  filling = false;
}

function updateModelList() {
  const provider = getProvider(ui.provider.value);
  ui.modelList.innerHTML = '';
  for (const name of provider.models || []) {
    const option = document.createElement('option');
    option.value = name;
    ui.modelList.appendChild(option);
  }
  ui.model.placeholder = provider.classic
    ? '标准翻译（无需模型）'
    : provider.modelPlaceholder || provider.defaultModel || '模型名称';
}

function renderKeyHint() {
  const provider = getProvider(ui.provider.value);
  if (provider.local) {
    setHint(ui.keyHint, 'Chrome 在本机翻译，无需密钥。', 'ok');
    return;
  }
  if (provider.noKey) {
    setHint(
      ui.keyHint,
      `待译文本将发给 ${provider.label.replace('（免 Key）', '')}，不脱敏。`,
      null
    );
    return;
  }
  if (!provider.requiresKey) {
    const check = validateBaseUrl(ui.baseUrl.value, provider.id);
    setHint(ui.keyHint, check.ok ? '本机模型将连接 ' + new URL(check.url).host : check.error, check.ok ? null : 'err');
    return;
  }

  const typed = validateBaseUrl(ui.baseUrl.value, ui.provider.value);
  const savedUrl = (state && state.settings && state.settings.baseUrl) || '';
  let sameEndpoint = false;
  try {
    sameEndpoint = !!(typed.ok && savedUrl && new URL(typed.url).origin === new URL(savedUrl).origin);
  } catch {
    sameEndpoint = false;
  }

  if (state && state.keys.hasKey && state.settings.provider === provider.id && sameEndpoint) {
    const scope = state.keys.scope === 'session' ? '仅本次会话' : '本机保存';
    const note = provider.classic
      ? `待译文本将发给 ${provider.label.replace('（免 Key）', '')}，不脱敏。`
      : '保存新密钥可替换原密钥。';
    setHint(
      ui.keyHint,
      `${state.keys.keyHint} · ${scope} · ${new URL(savedUrl).host}。${note}`,
      'ok'
    );
  } else if (state && state.keys.hasKey && !sameEndpoint) {
    setHint(ui.keyHint, '接口已变更。请为新接口填写密钥并点“保存凭证”。', 'err');
  } else if (state && state.keys.hasKey && state.settings.provider !== provider.id) {
    setHint(ui.keyHint, '请为新引擎填写密钥。', null);
  } else if (provider.credentialMode === 'pair') {
    setHint(
      ui.keyHint,
      `请填写 ${provider.keyLabel || '应用 ID'} 和 ${provider.secretLabel || '密钥'}。`,
      null
    );
  } else {
    setHint(ui.keyHint, '尚未保存密钥。更换引擎、协议、主机或端口时需单独配置。', null);
  }
}

function renderProviderDoc() {
  const provider = getProvider(ui.provider.value);
  ui.providerDoc.innerHTML = '';
  if (provider.local) {
    ui.providerDoc.textContent =
      'Chrome 内置翻译无需密钥。首次使用时，按网页提示点“启用本地翻译”下载模型。';
  } else if (provider.id === 'ollama') {
    ui.providerDoc.textContent =
      '请在本机启动 Ollama，仅允许必要的来源访问。接口仅限回环地址。';
  } else if (provider.id === 'lmstudio') {
    ui.providerDoc.textContent = '请在 LM Studio 启动本地服务，加载支持目标语言的模型。接口仅限回环地址。';
  } else if (provider.classic) {
    const docs = {
      bing:
        'Bing 支持多段一起翻译。长文可能触发限流。',
      tencent:
        '使用腾讯前，请在“隐私保护”中开启“允许腾讯翻译把正文放进 URL”。',
      volcengine:
        '火山逐段翻译。长文可能触发限流。'
    };
    ui.providerDoc.textContent = docs[provider.id] || '传统翻译无需密钥。';
    if (provider.keyUrl) {
      ui.providerDoc.append(' 服务地址 ');
      const link = document.createElement('a');
      link.href = provider.keyUrl;
      link.target = '_blank';
      link.rel = 'noreferrer';
      link.textContent = new URL(provider.keyUrl).host;
      ui.providerDoc.appendChild(link);
    }
  } else if (provider.keyUrl) {
    ui.providerDoc.append('获取密钥 ');
    const link = document.createElement('a');
    link.href = provider.keyUrl;
    link.target = '_blank';
    link.rel = 'noreferrer';
    link.textContent = provider.keyUrl;
    ui.providerDoc.appendChild(link);
  } else {
    ui.providerDoc.textContent = '请确认接口地址可信。测试连接时会向该地址发送密钥和测试句。';
  }
}

function debugDetail(entry) {
  const parts = [];
  if (entry.provider) parts.push('provider=' + entry.provider);
  if (entry.model && entry.model !== entry.provider) parts.push('model=' + entry.model);
  if (entry.host) parts.push('host=' + entry.host);
  if (entry.mode) parts.push('mode=' + entry.mode);
  if (Number.isFinite(entry.chars)) parts.push('chars=' + entry.chars);
  if (entry.engine) parts.push('engine=' + entry.engine);
  if (Number.isFinite(entry.ms)) parts.push('ms=' + entry.ms);
  if (Number.isFinite(entry.batches)) parts.push('batches=' + entry.batches);
  if (entry.code) parts.push('code=' + entry.code);
  if (entry.request?.method === 'TRANSLATE') {
    parts.push('本机翻译');
  } else if (entry.request) {
    // 摘要中隐藏查询参数，完整地址在详情中显示。
    let target = entry.request.url || '';
    try {
      const url = new URL(target);
      target = url.origin + url.pathname;
    } catch {
      /* 非标准 URL 原样显示 */
    }
    parts.push(`${entry.request.method || 'GET'} ${target}`);
    if (Number.isFinite(entry.response && entry.response.status)) {
      parts.push('→ ' + entry.response.status);
    }
  }
  return parts.join(' · ');
}

function renderDebug() {
  if (!ui.debugLog) return;
  const enabled = !!(state && state.settings && state.settings.debug === true);
  ui.debugLog.replaceChildren();
  if (ui.debugState) {
    ui.debugState.textContent = enabled ? '已开启' : '已关闭';
    ui.debugState.classList.toggle('on', enabled);
  }

  if (!debugEntries.length) {
    const empty = document.createElement('div');
    empty.className = 'debug-empty';
    empty.textContent = enabled
      ? '暂无日志。翻译或查词后，点“刷新”查看。'
      : '开启“记录调试日志”后，翻译或查词即可生成日志。';
    ui.debugLog.appendChild(empty);
  } else {
    for (const entry of debugEntries) {
      const row = document.createElement('div');
      row.className = 'debug-row';

      const time = document.createElement('span');
      time.className = 'debug-time';
      time.textContent = formatDebugTime(entry.at);

      const level = document.createElement('span');
      level.className = 'debug-level ' + (entry.level || 'info');
      level.textContent = String(entry.level || 'info').toUpperCase();

      const body = document.createElement('span');
      body.className = 'debug-body';
      const event = document.createElement('strong');
      event.textContent = `${entry.module || '-'}/${entry.event || '-'}`;
      body.appendChild(event);
      const detail = debugDetail(entry);
      if (detail) {
        const note = document.createElement('span');
        note.className = 'debug-note';
        note.textContent = detail;
        body.appendChild(note);
      }
      if (entry.request || entry.response) {
        const payload = document.createElement('details');
        payload.className = 'debug-payload';
        const summary = document.createElement('summary');
        summary.textContent = '请求与响应';
        const pre = document.createElement('pre');
        pre.className = 'debug-payload-body';
        // 仅在展开时渲染大段文本。
        payload.addEventListener('toggle', () => {
          if (payload.open && !pre.textContent) {
            pre.textContent = formatDebugPayload(entry);
          }
        });
        payload.append(summary, pre);
        body.appendChild(payload);
      }
      row.append(time, level, body);
      ui.debugLog.appendChild(row);
    }
  }

  renderDebugMeta();
  updateDebugControls();
}

function debugMetaSummary() {
  const enabled = !!(state && state.settings && state.settings.debug === true);
  if (!enabled) return '调试日志已关闭';
  const usedKb = (debugLogBytes(debugEntries) / 1024).toFixed(1);
  const budgetMb = (debugBudget / (1024 * 1024)).toFixed(0);
  const warning = debugIncomplete ? '部分日志未能保存 · ' : '';
  return `${warning}${debugEntries.length} 条 · 已用 ${usedKb} KB · 预算 ${budgetMb} MB`;
}

function renderDebugMeta(suffix = '') {
  if (!ui.debugMeta) return;
  const summary = debugMetaSummary();
  ui.debugMeta.textContent = suffix ? `${summary} · ${suffix}` : summary;
}

function updateDebugControls() {
  const enabled = !!(state && state.settings && state.settings.debug === true);
  const hasEntries = debugEntries.length > 0;
  if (ui.debugRefresh) ui.debugRefresh.disabled = !enabled;
  if (ui.debugExport) ui.debugExport.disabled = !enabled || !hasEntries;
  if (ui.debugCopy) ui.debugCopy.disabled = !hasEntries;
  if (ui.debugClear) ui.debugClear.disabled = !hasEntries;
}

let debugRevision = 0;
async function loadDebug() {
  const revision = debugRevision;
  const res = await send({ type: 'byok:get-debug-log' });
  if (revision !== debugRevision) return false;
  if (res && res.ok) {
    debugIncomplete = res.incomplete === true;
    debugEntries = res.enabled && Array.isArray(res.entries) ? res.entries : [];
    if (Number.isFinite(res.budget)) debugBudget = res.budget;
    if (state && state.settings) state.settings.debug = res.enabled === true;
    if (ui.debugMode) ui.debugMode.checked = res.enabled === true;
  } else {
    debugEntries = [];
  }
  renderDebug();
  return debugEntries.length > 0;
}

// 同步弹窗里的样式调整，不重置正在编辑的其他字段。
chrome.storage?.local?.onChanged?.addListener((changes) => {
  if (changes['byok.glossary']) glossary?.changed(changes['byok.glossary'].newValue);
  const change = changes['byok.settings'];
  if (!state || !change) return;
  // 保留本页的编辑内容，作废等待授权的操作，防止用户误把旧接口当作当前设置。
  if (!filling && !savingEngine && savedEngine && Object.keys(savedEngine).some(
    key => change.oldValue?.[key] !== change.newValue?.[key] &&
      savedEngine[key] !== (change.newValue || DEFAULT_SETTINGS)[key]
  )) {
    formRevision++;
    setTest('其他设置页已更改引擎、接口或模型。请刷新查看当前设置。', 'err');
  }
  if (change.oldValue?.skipTargetLanguage !== change.newValue?.skipTargetLanguage) {
    state.settings.skipTargetLanguage = ui.skipTargetLanguage.checked = change.newValue?.skipTargetLanguage !== false;
    setHint(ui.skipResult, '');
  }
  for (const [name, update] of Object.entries(appearance)) {
    if (change.oldValue?.[name] !== change.newValue?.[name]) update(change.newValue?.[name]);
  }
  // 在其他设置页关闭调试或清空数据时，也移除当前页已展开的正文。
  if (change.oldValue?.debug === change.newValue?.debug) return;
  debugRevision++;
  debugIncomplete = false;
  state.settings.debug = ui.debugMode.checked = change.newValue?.debug === true;
  debugEntries = [];
  renderDebug();
});

function setSiteMessage(text, kind = '') {
  if (!ui.siteMeta) return;
  ui.siteMeta.textContent = text;
  ui.siteMeta.className = 'site-meta' + (kind ? ' ' + kind : '');
}

const incognito = chrome.extension?.inIncognitoContext === true;
function renderSites() {
  if (!ui.siteList) return;
  ui.siteList.innerHTML = '';
  const rules = (state && state.rules) || {};
  const hosts = Object.keys(rules).filter((host) => rules[host] && rules[host].auto);
  ui.addSiteBtn.disabled = incognito;
  setSiteMessage(incognito ? '请在普通窗口更改自动翻译规则。' : `已配置 ${hosts.length} 个站点`);
  if (!hosts.length) {
    const empty = document.createElement('div');
    empty.className = 'site-empty';
    empty.textContent = incognito ? '暂无站点。' : '暂无站点。点“添加站点”授权，或在扩展弹窗中开启自动翻译。';
    ui.siteList.appendChild(empty);
    return;
  }
  for (const host of hosts) {
    const row = document.createElement('div');
    row.className = 'site-item';

    const name = document.createElement('span');
    name.className = 'host';
    const rule = rules[host];
    name.textContent = rule.origin || host;
    const tag = document.createElement('span');
    tag.className = 'tag';
    const label = rule.provider ? getProvider(rule.provider).label : '旧规则 · 仅限 Chrome 内置翻译';
    tag.textContent = '已授权 · ' + label;
    name.title = [name.textContent, tag.textContent, rule.baseUrl].filter(Boolean).join(' · ');
    name.appendChild(tag);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ghost';
    btn.textContent = '移除';
    btn.disabled = incognito;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = '移除中…';
      const res = await send({ type: 'byok:set-rule', host, rule: { auto: false } });
      if (res && res.ok) {
        state.rules = res.rules || {};
        renderSites();
        setSiteMessage(`已移除 ${host}`, 'ok');
      } else {
        btn.disabled = false;
        btn.textContent = '移除';
        setSiteMessage((res && res.error) || '移除站点失败', 'err');
      }
    });

    row.append(name, btn);
    ui.siteList.appendChild(row);
  }
}

function setSiteError(text) {
  if (!ui.siteError) return;
  ui.siteError.textContent = text || '';
  ui.siteError.hidden = !text;
}

let siteDestination;
function openSiteDialog() {
  if (!ui.siteDialog || !state || incognito) return;
  siteDestination = {provider: state.settings.provider, baseUrl: state.settings.baseUrl};
  const provider = getProvider(siteDestination.provider);
  const destination = provider.local ? 'Chrome 内置翻译' : provider.label + ' · ' + state.settings.baseUrl;
  $('#siteDialogLead').textContent = '授权 ' + destination + ' 自动翻译正文。仅当协议、域名、端口和本站接收方都匹配时生效。';
  ui.siteInput.value = '';
  setSiteError('');
  ui.siteSubmit.disabled = false;
  ui.siteSubmit.textContent = '添加并授权';
  if (typeof ui.siteDialog.showModal === 'function') {
    ui.siteDialog.showModal();
  } else {
    ui.siteDialog.setAttribute('open', '');
  }
  requestAnimationFrame(() => ui.siteInput.focus());
}

function closeSiteDialog() {
  if (!ui.siteDialog) return;
  if (typeof ui.siteDialog.close === 'function' && ui.siteDialog.open) {
    ui.siteDialog.close();
  } else {
    ui.siteDialog.removeAttribute('open');
  }
  ui.addSiteBtn.focus({ preventScroll: true });
}

async function addSite(event) {
  if (event) event.preventDefault();
  if (!state || incognito || ui.siteSubmit.disabled) return;
  const parsed = normalizeSiteHost(ui.siteInput.value);
  if (!parsed.ok) {
    setSiteError(parsed.error);
    ui.siteInput.focus();
    return;
  }
  const host = parsed.host;
  const rule = createSiteRule(ui.siteInput.value, siteDestination);
  if (state.rules && state.rules[host] && state.rules[host].auto) {
    setSiteError(`${host} 已有规则，请先移除再添加。`);
    return;
  }

  setSiteError('');
  ui.siteSubmit.disabled = true;
  ui.siteSubmit.textContent = '正在申请权限…';
  try {
    // Chrome 要求在点击时直接申请权限。
    const granted = await chrome.permissions.request({
      origins: [originPattern(rule.origin)]
    });
    if (!granted) {
      setSiteError('浏览器没有授予该站点权限。');
      return;
    }
    const res = await send({ type: 'byok:set-rule', host, rule });
    if (!res || !res.ok) {
      setSiteError((res && res.error) || '保存站点规则失败');
      return;
    }
    state.rules = res.rules || {};
    renderSites();
    closeSiteDialog();
    setSiteMessage(`已授权 ${host}，请在本站弹窗查看自动翻译状态。`, 'ok');
  } catch (error) {
    setSiteError('未能添加站点。' + (error && error.message ? error.message : error));
  } finally {
    ui.siteSubmit.disabled = false;
    ui.siteSubmit.textContent = '添加并授权';
  }
}

function engineSnapshot({ provider, baseUrl, model }) {
  return { provider, baseUrl, model };
}

function persistEngine(extra = {}) {
  clearTimeout(saveTimer);
  if (filling || !state) return false;
  const provider = getProvider(ui.provider.value);
  let endpoint = '';
  if (provider.local) {
    ui.baseUrl.classList.remove('invalid');
  } else if (provider.classic) {
    endpoint = provider.baseUrl;
    ui.baseUrl.classList.remove('invalid');
  } else {
    const check = validateBaseUrl(ui.baseUrl.value, ui.provider.value);
    if (!check.ok) {
      ui.baseUrl.classList.add('invalid');
      setHint(ui.keyHint, check.error, 'err');
      return false;
    }
    endpoint = check.url;
    ui.baseUrl.classList.remove('invalid');
  }

  const patch = {
    provider: ui.provider.value,
    baseUrl: endpoint,
    model: provider.local || provider.classic ? provider.defaultModel : ui.model.value.trim(),
    ...extra
  };

  // 同页连续编辑按提交顺序比对。其他偏好的保存结果不能替换表单的引擎快照。
  const result = engineWrites.then(() => saveEngine(patch));
  engineWrites = result.catch(() => {});
  return result;
}

async function saveEngine(patch) {
  if (filling) return false;
  savingEngine = true;
  const res = await send({ type: 'byok:save-settings', patch: { ...patch, expectedEngine: savedEngine } })
    .finally(() => { savingEngine = false; });
  if (!res.ok) {
    setHint(ui.keyHint, res.error || '保存失败', 'err');
    setTest(res.error || '保存失败', 'err');
    return false;
  }
  savedEngine = engineSnapshot(res.settings);
  state.settings = res.settings;
  // 切换引擎后同步密钥状态。
  const fresh = await loadState();
  if (!fresh.ok) state.settings = res.settings;
  renderSites();
  return true;
}

function schedulePersist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(persistEngine, 500);
}

/* 表单事件 */

ui.provider.addEventListener('change', async () => {
  await chooseProvider(ui.provider.value);
});

for (const button of ui.modeButtons) {
  button.addEventListener('click', () => {
    void switchMode(button.dataset.mode);
  });
}

ui.apiKey.addEventListener('input', () => {
  const key = ui.apiKey.value.trim();
  if (!key) {
    keyDraftOrigin = '';
    return;
  }
  if (!keyDraftOrigin) keyDraftOrigin = currentOrigin();
});

ui.baseUrl.addEventListener('input', () => {
  renderKeyHint();
  guardDraftKey();
  schedulePersist();
});
ui.model.addEventListener('input', schedulePersist);
// 只提交用户刚改过的字段，避免旧表单覆盖另一页的修改。
for (const id of ['targetLang', 'mode', 'maxChars', 'pageCharBudget', 'concurrency', 'floatingBall']) {
  const field = ui[id];
  const key = id === 'maxChars' ? 'maxCharsPerRequest' : id;
  field.addEventListener('change', async () => {
    if (filling || !state) return;
    const attr = field.type === 'checkbox' ? 'checked' : 'value';
    const value = field.type === 'number' ? Number(field.value) : field[attr];
    field.disabled = true;
    setHint(ui.styleResult, '');
    const res = await send({ type: 'byok:save-settings', patch: { [key]: value } });
    field.disabled = false;
    if (res.ok) state.settings[key] = res.settings[key];
    else setHint(ui.styleResult, res.error || '保存失败，请重试。', 'err');
    field[attr] = state.settings[key];
  });
}
ui.skipTargetLanguage.addEventListener('change', async () => {
  const checked = ui.skipTargetLanguage.checked;
  ui.skipTargetLanguage.disabled = true;
  setHint(ui.skipResult, '');
  const res = await send({ type: 'byok:save-settings', patch: { skipTargetLanguage: checked } });
  ui.skipTargetLanguage.disabled = false;
  if (ui.skipTargetLanguage.checked !== checked) return;
  if (res.ok) state.settings.skipTargetLanguage = res.settings.skipTargetLanguage;
  else {
    ui.skipTargetLanguage.checked = state.settings.skipTargetLanguage;
    setHint(ui.skipResult, res.error || '未能保存，请重试。', 'err');
  }
});
// 接口地址无效时仍允许单独撤销授权。
for (const id of ['masking', 'tencentUrlText', 'onlineDictionary', 'remoteContext']) {
  ui[id].addEventListener('change', async () => {
    ui[id].disabled = true;
    const res = await send({type: 'byok:save-settings', patch: { [id]: ui[id].checked }});
    ui[id].disabled = false;
    if (res.ok) {
      state.settings = res.settings;
      renderSites();
      setHint(ui.privacyResult, '已保存', 'ok');
    } else {
      ui[id].checked = state.settings[id];
      setHint(ui.privacyResult, res.error || '未能保存，请重试。', 'err');
    }
  });
}
ui.residentAccess.addEventListener('change', async () => {
  const enabled = ui.residentAccess.checked;
  ui.residentAccess.disabled = true;
  try {
    if (enabled && !(await chrome.permissions.request({ origins: ALL_SITES }))) {
      throw new Error('未获全站权限。仍可点扩展图标翻译当前页。');
    }
    const result = await send({type: 'byok:resident-access', enabled});
    if (!result.ok) throw new Error(result.error || '操作失败');
    state.settings = result.settings;
    setHint(ui.accessResult, enabled ? '已授权，刷新网页后生效。' : '已关闭全站悬浮球和划词。', 'ok');
  } catch (error) {
    ui.residentAccess.checked = !enabled;
    setHint(ui.accessResult, error.message, 'err');
  } finally {
    ui.residentAccess.disabled = false;
  }
});

ui.addSiteBtn.addEventListener('click', openSiteDialog);
ui.siteForm.addEventListener('submit', addSite);
ui.siteCancel.addEventListener('click', closeSiteDialog);
ui.siteClose.addEventListener('click', closeSiteDialog);
ui.siteInput.addEventListener('input', () => setSiteError(''));
ui.siteDialog.addEventListener('click', (event) => {
  if (event.target === ui.siteDialog) closeSiteDialog();
});
ui.siteDialog.addEventListener('close', () => {
  setSiteError('');
  ui.siteSubmit.disabled = false;
  ui.siteSubmit.textContent = '添加并授权';
});

for (const radio of document.querySelectorAll('input[name="keyScope"]')) {
  radio.addEventListener('change', async () => {
    const provider = getProvider(ui.provider.value);
    const check = validateBaseUrl(ui.baseUrl.value, provider.id);
    if (!check.ok) return;
    const snapshot = connectionSnapshot(provider, check.url);
    const saved = await persistEngine({ keyScope: snapshot.scope });
    if (!saved || !snapshot.unchanged() || !state?.keys.hasKey) return;
    // 选择会话存储时，也要迁移已保存的密钥。
    const res = await send({
      type: 'byok:set-key-scope',
      provider: snapshot.provider,
      baseUrl: snapshot.baseUrl,
      scope: snapshot.scope
    });
    if (res.ok) {
      state.keys = res.keys;
      renderKeyHint();
    }
  });
}

ui.toggleKey.addEventListener('click', () => {
  const show = ui.apiKey.type === 'password';
  ui.apiKey.type = show ? 'text' : 'password';
  ui.toggleKey.textContent = show ? '隐藏' : '显示';
});

ui.toggleSecret.addEventListener('click', () => {
  const show = ui.secretKey.type === 'password';
  ui.secretKey.type = show ? 'text' : 'password';
  ui.toggleSecret.textContent = show ? '隐藏' : '显示';
});

ui.saveKey.addEventListener('click', async () => {
  const provider = getProvider(ui.provider.value);
  const key = draftKey(provider);
  if (!key) {
    setHint(
      ui.keyHint,
      provider.credentialMode === 'pair'
        ? `请填写 ${provider.keyLabel || '应用 ID'} 和 ${provider.secretLabel || '密钥'}。`
        : '请先粘贴密钥。',
      'err'
    );
    return;
  }
  guardDraftKey();
  if (!ui.apiKey.value.trim()) return;
  const check = validateBaseUrl(ui.baseUrl.value, ui.provider.value);
  if (!check.ok) {
    setHint(ui.keyHint, check.error, 'err');
    return;
  }

  // Chrome 要求先在点击时申请权限，再异步保存。
  const snapshot = connectionSnapshot(provider, check.url);
  const granted = await chrome.permissions.request({ origins: [originPattern(check.url)] }).catch(() => false);
  if (!snapshot.unchanged()) return;
  if (!granted) {
    setHint(ui.keyHint, '未获接口访问权限，凭证未保存。', 'err');
    return;
  }

  const saved = await persistEngine();
  if (!saved || !snapshot.unchanged()) return;

  const res = await send({
    type: 'byok:save-key',
    provider: snapshot.provider,
    baseUrl: snapshot.baseUrl,
    key: snapshot.key,
    scope: snapshot.scope
  });
  if (!snapshot.unchanged()) return;
  if (!res.ok) {
    setHint(ui.keyHint, res.error || '保存凭证失败', 'err');
    return;
  }

  ui.apiKey.value = '';
  ui.secretKey.value = '';
  keyDraftOrigin = '';
  await loadState();
  renderKeyHint();
  setHint(ui.keyHint, `已为 ${res.keys.endpoint} 保存凭证 ${res.keys.keyHint}。`, 'ok');
});

ui.testBtn.addEventListener('click', async () => {
  const provider = getProvider(ui.provider.value);
  if (provider.local) {
    if (!('Translator' in self)) {
      setTest('当前 Chrome 不支持内置翻译。请更新浏览器或更换引擎。', 'err');
      return;
    }
    setTest('正在检查从英语译到目标语言的能力…', null);
    try {
      const availability = await Translator.availability({
        sourceLanguage: 'en',
        targetLanguage: translatorLang(ui.targetLang.value)
      });
      if (availability === 'unavailable') {
        setTest('当前设备不支持从英语译到目标语言，请更换引擎。', 'err');
      } else if (availability === 'available') {
        setTest('本地翻译模型已就绪。', 'ok');
      } else {
        setTest('本地翻译可用。首次使用需下载语言模型。', 'ok');
      }
    } catch (error) {
      setTest('本地翻译不可用。' + (error.message || error), 'err');
    }
    return;
  }

  if (provider.noKey) {
    setTest('正在测试翻译…', null);
    const snapshot = connectionSnapshot(provider, provider.baseUrl);
    const saved = await persistEngine();
    if (!saved || !snapshot.unchanged()) return;
    const res = await send({
      type: 'byok:test',
      provider: snapshot.provider,
      baseUrl: snapshot.baseUrl,
      model: snapshot.model,
      key: ''
    });
    if (!res.ok) {
      setTest(res.error || '测试失败', 'err');
      return;
    }
    setTest(`连接成功 · ${res.meta.provider} · ${res.meta.elapsedMs} ms · ${res.sample}`, 'ok');
    return;
  }

  const hadDraftKey = Boolean(ui.apiKey.value.trim() || ui.secretKey.value.trim());
  guardDraftKey();
  if (hadDraftKey && !ui.apiKey.value.trim()) {
    setTest('接口已变更。请重新粘贴密钥再测试。', 'err');
    return;
  }
  if (ui.secretKey.value.trim() && !ui.apiKey.value.trim()) {
    setTest('需要同时填写应用 ID 和密钥。', 'err');
    return;
  }
  const check = validateBaseUrl(ui.baseUrl.value, ui.provider.value);
  if (!check.ok) {
    setTest(check.error, 'err');
    return;
  }
  if (!ui.model.value.trim()) {
    setTest('请填写模型名称。', 'err');
    return;
  }

  setTest('正在申请接口访问权限…', null);
  const snapshot = connectionSnapshot(provider, check.url);
  const granted = await chrome.permissions.request({ origins: [originPattern(check.url)] }).catch(() => false);
  if (!snapshot.unchanged()) return;
  if (!granted) {
    setTest('未获接口访问权限，无法测试。', 'err');
    return;
  }

  const saved = await persistEngine();
  if (!saved || !snapshot.unchanged()) return;

  setTest('正在测试连接…', null);
  const res = await send({
    type: 'byok:test',
    provider: snapshot.provider,
    baseUrl: snapshot.baseUrl,
    model: snapshot.model,
    key: snapshot.key
  });
  if (!snapshot.unchanged()) return;

  if (!res.ok) {
    setTest(res.error || '测试失败', 'err');
    return;
  }
  setTest(`连接成功 · ${res.meta.provider} · ${res.meta.model} · ${res.meta.elapsedMs} ms · ${res.sample}`, 'ok');
});

ui.debugMode.addEventListener('change', async () => {
  const want = ui.debugMode.checked;
  const saved = await send({ type: 'byok:save-settings', patch: { debug: want } });
  if (saved.ok) state.settings = saved.settings;
  if (!saved.ok) {
    ui.debugMode.checked = !want;
    renderDebug();
    return;
  }
  debugEntries = [];
  if (want) await loadDebug();
  else renderDebug();
});

ui.debugRefresh.addEventListener('click', () => {
  void loadDebug();
});

function downloadText(filename, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // 等浏览器开始下载后再释放 URL。
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

ui.debugExport.addEventListener('click', async () => {
  if (ui.debugExport.disabled || !(await loadDebug())) return;
  const text = formatDebugExport(debugEntries, { exportedAt: Date.now() });
  downloadText(buildDebugExportFilename(new Date()), text, 'text/plain;charset=utf-8');
  renderDebugMeta('已导出');
});

ui.debugCopy.addEventListener('click', async () => {
  if (!(await loadDebug())) {
    ui.debugMeta.textContent = '没有可复制的日志';
    return;
  }
  const text = `BYOK翻译 调试日志 · ${debugEntries.length} 条\n` + formatDebugLog(debugEntries);
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    /* 无剪贴板权限时回退到隐藏 textarea */
  }
  if (!ok) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    document.body.appendChild(area);
    area.select();
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
  }
  renderDebugMeta(ok ? '已复制' : '复制失败，请选中日志手动复制');
});

ui.debugClear.addEventListener('click', async () => {
  const res = await send({ type: 'byok:clear-debug-log' });
  if (!res || !res.ok) {
    renderDebugMeta((res && res.error) || '清空失败');
    return;
  }
  debugRevision++;
  debugIncomplete = false;
  debugEntries = [];
  renderDebug();
  renderDebugMeta('已清空');
});

ui.feedbackBtn.addEventListener('click', () => {
  openFeedbackDialog({
    // 反馈仅在设置页填写，不传入来源网页地址。
    pageUrl: '',
    version: chrome.runtime.getManifest().version
  });
});

ui.exportBtn.addEventListener('click', async () => {
  await loadState();
  if (!state) return;
  const payload = {
    exportedAt: new Date().toISOString(),
    note: '不含已保存的密钥和术语库',
    settings: state.settings,
    rules: state.rules
  };
  downloadText('byok-translator-settings.json', JSON.stringify(payload, null, 2), 'application/json');
  setTest('设置已导出（不含密钥和术语库）。', 'ok');
});

ui.clearMemory.addEventListener('click', async () => {
  if (!window.confirm('立即关闭并清除所有站点的翻译记忆？已显示的译文会保留到还原原文。此操作无法撤销。')) return;
  ui.clearMemory.disabled = ui.clearBtn.disabled = true;
  setHint(ui.memoryResult, '正在清除…');
  const res = await send({ type: 'byok:clear-memory' });
  ui.clearMemory.disabled = ui.clearBtn.disabled = false;
  if (res.ok) setHint(ui.memoryResult, '已清除全部翻译记忆，所有站点的记忆均已关闭。', 'ok');
  else setHint(ui.memoryResult, res.error || '记忆清除失败，请重试。', 'err');
});

ui.clearBtn.addEventListener('click', async () => {
  const ok = window.confirm('清除全部设置、密钥、自定义术语、翻译记忆、站点规则、日志、统计和单词评价，并撤销可选授权？预置术语将恢复默认分组。此操作无法撤销。');
  if (!ok) return;
  clearTimeout(saveTimer);
  formRevision++;
  filling = true;
  ui.clearMemory.disabled = ui.clearBtn.disabled = true;
  setHint(ui.memoryResult, '正在清除…');
  await engineWrites;
  const cleared = await send({ type: 'byok:clear-all' });
  // 后台最后删除记忆库。即使这一步失败，设置、授权和密钥也已清除。
  if (cleared.ok || cleared.code === 'MEMORY_CLEAR_FAILED') {
    const fresh = await loadState();
    if (!fresh.ok) {
      state = {...state, settings:{...DEFAULT_SETTINGS}, keys:{hasKey:false}, rules:{}};
    }
    clearTimeout(saveTimer);
    fillForm();
    glossary?.changed();
    debugRevision++;
    debugEntries = [];
    debugIncomplete = false;
    renderDebug();
    setTest('');
  }
  filling = false;
  ui.clearMemory.disabled = ui.clearBtn.disabled = false;
  if (cleared.ok) setHint(ui.memoryResult, '已清除全部本地数据。', 'ok');
  else setHint(ui.memoryResult, cleared.error || '未能清除全部数据，请重试。', 'err');
});

/* 页面初始化 */

function initToc() {
  const links = [...document.querySelectorAll('.toc a[href^="#"]')];
  const sections = links
    .map((link) => document.querySelector(link.getAttribute('href')))
    .filter(Boolean);
  if (!links.length || !sections.length) return;

  let frame = 0;
  let clickLockUntil = 0;

  const setActive = (id) => {
    for (const link of links) {
      const on = link.getAttribute('href') === '#' + id;
      link.classList.toggle('active', on);
      if (on) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    }
  };

  const update = () => {
    frame = 0;
    if (Date.now() < clickLockUntil) return;
    const offset = window.innerWidth <= 860 ? 96 : 120;
    let current = sections[0];
    for (const section of sections) {
      if (section.getBoundingClientRect().top <= offset) current = section;
    }
    setActive(current.id);
  };

  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(update);
  };

  // 滚动结束前保持目标分区高亮。
  for (const link of links) {
    link.addEventListener('click', () => {
      const id = link.getAttribute('href').slice(1);
      if (!id) return;
      clickLockUntil = Date.now() + 1200;
      setActive(id);
    });
  }

  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule);
  update();
  const initial = location.hash ? location.hash.slice(1) : '';
  if (initial && sections.some((section) => section.id === initial)) setActive(initial);
}

async function init() {
  ui.version.textContent = 'v' + chrome.runtime.getManifest().version;
  const res = await loadState();
  if (!res.ok) {
    setHint(ui.keyHint, res.error || '读取设置失败，刷新页面重试', 'err');
    return;
  }
  fillForm();
  glossary = initGlossary(send, downloadText);
  initToc();
  renderDebug();
  if (state && state.settings && state.settings.debug) void loadDebug();
  if (location.hash === '#feedback') ui.feedbackBtn.click();
  if (location.hash === '#privacy' || location.hash === '#glossary') {
    document.getElementById(location.hash.slice(1)).scrollIntoView({ block: 'start' });
  }
}

init();
