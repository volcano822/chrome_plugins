/* 后台负责授权、密钥和联网请求。网页脚本只接收翻译结果和所需配置。 */

import {
  DEFAULT_SETTINGS,
  ALL_SITES,
  allowsAuto,
  MODES,
  TARGET_LANGS,
  hostFromUrl,
  normalizeSettings,
  resolveSiteEngine,
  normalizeSiteRule,
  maskKey
} from './lib/settings.js';
import {
  PROVIDERS,
  buildChatRequest,
  getProvider,
  originPattern,
  validateBaseUrl
} from './lib/providers.js';
import { buildTranslateMessages, isPrecisionPreset, parseTranslationPayload } from './lib/prompt.js';
import { readSite, writeSite, readPolicy, setMemoryDays, setSiteEngine, revokeAllMemory } from './lib/site-reading.js';
import { readMemory, writeMemory, clearMemory } from './lib/translation-memory.js';
import { createGlossaryMatcher, glossaryFor, normalizeGlossary, restoreTerms } from './lib/glossary.js';
import { findResidualSecrets, maskItems, redact, restoreText } from './lib/privacy.js';
import { chunkItems, estimateMaxTokens } from './lib/text.js';
import { translateClassic } from './lib/classic.js';
import { dictionaryCandidates, normalizeWordEntries } from './lib/word.js';
import { createDebugSession } from './lib/debug-session.js';
import {
  DEBUG_BYTE_BUDGET,
  PAGE_DEBUG_EVENTS,
  SELECTION_DEBUG_EVENTS,
  createRateLimiter
} from './lib/debug.js';

const EXT_ID = chrome.runtime.id;
const EXT_ORIGIN = `chrome-extension://${EXT_ID}/`;
const STORE = {
  settings: 'byok.settings',
  glossary: 'byok.glossary',
  keys: 'byok.keys',
  rules: 'byok.siteRules',
  stats: 'byok.stats',
  runsPrefix: 'byok.run.'
};
const PAGE_SCRIPTS = [
  'lib/term-tokens.js', 'lib/sensitive-text.js', 'lib/reading-rules.js',
  'lib/region-selectors.js', 'lib/card-regions.js', 'lib/region-picker.js',
  'ball.js', 'selection.js', 'content.js'
];
const MAX_ITEMS = 50;
const MAX_TOTAL_CHARS = 24000;

// 日志默认关闭，只写浏览器会话。
const debug = createDebugSession(chrome.storage.session);
const debugLog = debug.write;
let debugReady = null;
const allowPageDebug = createRateLimiter({ limit: 12, windowMs: 60000 });
// 划词包含查词和翻译等多个事件，单独限流。
const allowSelectionDebug = createRateLimiter({ limit: 120, windowMs: 60000 });

function configureDebug(settings) {
  debug.configure(settings?.debug === true && !clearingData);
  debugReady = Promise.resolve();
}

function ensureDebugConfigured() {
  if (!debugReady) {
    // 启动时的异步读取不能覆盖其间已保存的新设置。
    const pending = getSettings().then(settings => {
      if (debugReady === pending) configureDebug(settings);
    }).catch(() => {
      if (debugReady === pending) debugReady = null;
    });
    debugReady = pending;
  }
  return debugReady;
}

async function clearDebugLog() {
  if (!await debug.clear()) throw new AppError('LOG_CLEAR_FAILED', '未能清空日志，请重试。');
}

// 在每次实际发送前绑定当时的调试会话，包含重试和长文分片。
function captureExchange(settings) {
  const log = debug.capture();
  return ({ providerId, request, response, code }) => log({
    module: 'provider',
    event: 'exchange',
    provider: providerId || settings.provider,
    model: settings.model,
    host: hostFromUrl(settings.baseUrl),
    code,
    request,
    response
  });
}


// 本机翻译使用固定标识，页面消息不能指定网络地址或请求头。
function localExchange({ text, sourceLang, targetLang, chunks }, result, error) {
  if (typeof text !== 'string' || !text || text.length > 6000) return null;
  const language = /^[a-z]{2,3}(?:-[a-z]{2,8})?$/i;
  if (!language.test(sourceLang) || !language.test(targetLang)) return null;
  const body = { text, sourceLang, targetLang };
  if (Array.isArray(chunks) && chunks.every(part => typeof part === 'string')) body.chunks = chunks;
  return {
    request: { method: 'TRANSLATE', url: 'local://chrome-translator', body },
    response: typeof result === 'string' ? { body: result } : { error: error || 'LOCAL_FAILED' }
  };
}

async function notifyTabs(message) {
  const tabs = await chrome.tabs.query({});
  if (message.type === 'byok:debug-enabled' && message.enabled !== debug.enabled) return;
  await Promise.allSettled(tabs.filter(tab => tab.id).map(tab =>
    chrome.tabs.sendMessage(tab.id, message)
  ));
}

/* 工具 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class AppError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function readLocal(key, fallback) {
  const data = await chrome.storage.local.get(key);
  const value = data[key];
  return value === undefined ? fallback : value;
}

async function getSettings() {
  const raw = await readLocal(STORE.settings, null);
  return normalizeSettings(raw || DEFAULT_SETTINGS);
}

// 词表不放进普通设置，避免随页面配置或设置导出一起传递。
async function getGlossary() {
  return normalizeGlossary(await readLocal(STORE.glossary, {}));
}

let glossaryChain = Promise.resolve();
function saveGlossary(input, add) {
  const operation = glossaryChain.then(async () => {
    const current = await getGlossary();
    if (add) input = { ...current, entries: [...current.entries, add] };
    if (typeof input?.revision !== 'string' || typeof input.enabled !== 'boolean' || !Array.isArray(input.entries)) {
      throw new AppError('GLOSSARY_INVALID', '术语库数据不完整。');
    }
    if (current.revision !== input.revision) {
      throw new AppError('GLOSSARY_CONFLICT', '术语库已在其他页面修改，请刷新后重试。');
    }
    let glossary;
    try {
      // 旧版设置页只会提交自定义词条，保留已选的预置分组。
      glossary = normalizeGlossary({ presets: current.presets, ...input, revision: crypto.randomUUID() });
    } catch (error) {
      throw new AppError('GLOSSARY_INVALID', error.message);
    }
    if (clearingData) throw new AppError('CANCELLED', '正在清空数据，请稍候。');
    await chrome.storage.local.set({ [STORE.glossary]: glossary });
    return glossary;
  });
  glossaryChain = operation.then(() => {}, () => {});
  return operation;
}

// 隐私开关与表单自动保存可能同时到达。读、合并和落盘须作为一个操作执行。
let settingsChain = Promise.resolve();
function saveSettings(patch) {
  const next = settingsChain.then(() => writeSettings(patch));
  settingsChain = next.catch(() => {});
  return next;
}

async function writeSettings(patch) {
  const current = await getSettings();
  const expected = patch?.expectedEngine;
  if (expected && ['provider', 'baseUrl', 'model'].some(key => expected[key] !== current[key])) {
    throw new AppError('PRIVACY_CHANGED', '其他设置页已更改引擎、接口或模型。请刷新后重试。');
  }
  const merged = { ...current, ...(patch || {}) };
  const provider = getProvider(merged.provider);
  if (!provider.local && !provider.classic && merged.baseUrl) {
    const checked = validateBaseUrl(merged.baseUrl, provider.id);
    if (!checked.ok) throw new AppError('BAD_BASE_URL', checked.error);
  }
  const next = normalizeSettings(merged);
  // 上次关闭若清理失败，不能把旧报文带入下一轮。
  if (next.debug && !current.debug) await clearDebugLog();
  if (clearingData) throw new AppError('CANCELLED', '正在清空数据，请稍候');
  await chrome.storage.local.set({ [STORE.settings]: next });
  // 让落盘、开关和清空在同一队列内生效，避免后续标签清理交错时恢复旧设置。
  configureDebug(next);
  if (next.debug && !current.debug) debugLog({ module: 'settings', event: 'enabled' });
  const shouldClear = !next.debug && (current.debug || patch?.debug === false);
  const clearFailed = shouldClear && !await debug.clear();
  return { before: current, settings: next, clearFailed };
}

async function getKeys(area = 'local') {
  const store = area === 'session' ? chrome.storage.session : chrome.storage.local;
  const data = await store.get(STORE.keys);
  return data[STORE.keys] && typeof data[STORE.keys] === 'object' ? data[STORE.keys] : {};
}

// 密钥按提供商和来源隔离。同源路径共用密钥。
function keyId(providerId, baseUrl) {
  try {
    return `${providerId}@${new URL(baseUrl).origin}`;
  } catch {
    return `${providerId}@invalid`;
  }
}

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

async function getKey(providerId, baseUrl) {
  const provider = getProvider(providerId);
  if (!provider.requiresKey) return '';

  const id = keyId(providerId, baseUrl);
  const session = await getKeys('session');
  if (typeof session[id] === 'string' && session[id]) return session[id];
  const local = await getKeys('local');
  if (typeof local[id] === 'string' && local[id]) return local[id];

  // 旧密钥没有绑定来源，只允许在官方默认接口使用。
  if (provider.id !== 'custom' && sameOrigin(baseUrl, provider.baseUrl)) {
    if (typeof session[providerId] === 'string' && session[providerId]) return session[providerId];
    if (typeof local[providerId] === 'string' && local[providerId]) return local[providerId];
  }
  return '';
}

async function saveKey(providerId, baseUrl, rawKey, scope) {
  const provider = getProvider(providerId);
  const check = validateBaseUrl(baseUrl || provider.baseUrl, provider.id);
  if (!check.ok) throw new AppError('BAD_BASE_URL', check.error);

  const key = String(rawKey || '').trim();
  if (key && (key.length > 400 || /\s/.test(key))) {
    throw new AppError('BAD_KEY', '密钥最多 400 个字符，不能包含空格或换行');
  }
  if (provider.requiresKey && !key) {
    throw new AppError('BAD_KEY', `这个提供商需要 ${provider.keyLabel || 'API Key'}`);
  }

  const id = keyId(providerId, check.url);
  const local = await getKeys('local');
  const session = await getKeys('session');
  if (scope === 'session') {
    if (key) session[id] = key;
    else delete session[id];
    delete local[id];
  } else {
    if (key) local[id] = key;
    else delete local[id];
    delete session[id];
  }
  // 旧结构里的无地址密钥不再保留，避免被任何新地址复用
  delete local[providerId];
  delete session[providerId];

  await chrome.storage.local.set({ [STORE.keys]: local });
  await chrome.storage.session.set({ [STORE.keys]: session });
  return {
    hasKey: !!key,
    keyHint: maskKey(key),
    scope: key ? scope : 'none',
    endpoint: new URL(check.url).host
  };
}

// 在长期存储和会话存储之间迁移密钥，不更换接口。
async function moveKeyScope(providerId, baseUrl, scope) {
  const key = await getKey(providerId, baseUrl);
  if (!key) return keyStatus(providerId, baseUrl);
  return saveKey(providerId, baseUrl, key, scope);
}

async function keyStatus(providerId, baseUrl) {
  const provider = getProvider(providerId);
  if (!provider.requiresKey) {
    return {
      hasKey: true,
      keyHint: provider.classic ? '免 Key 网页翻译' : '本机模型无需密钥',
      scope: 'none'
    };
  }

  const id = keyId(providerId, baseUrl);
  const session = await getKeys('session');
  const local = await getKeys('local');
  if (typeof session[id] === 'string' && session[id]) {
    return { hasKey: true, keyHint: maskKey(session[id]), scope: 'session' };
  }
  if (typeof local[id] === 'string' && local[id]) {
    return { hasKey: true, keyHint: maskKey(local[id]), scope: 'local' };
  }

  if (provider.id !== 'custom' && sameOrigin(baseUrl, provider.baseUrl)) {
    if (typeof session[providerId] === 'string' && session[providerId]) {
      return { hasKey: true, keyHint: maskKey(session[providerId]), scope: 'session' };
    }
    if (typeof local[providerId] === 'string' && local[providerId]) {
      return { hasKey: true, keyHint: maskKey(local[providerId]), scope: 'local' };
    }
  }
  return { hasKey: false, keyHint: '', scope: 'none' };
}

async function getRules() {
  const rules = await readLocal(STORE.rules, {});
  const out = {};
  for (const [host, rule] of Object.entries(rules || {})) {
    const normalized = normalizeSiteRule(rule);
    if (normalized) out[host] = normalized;
  }
  return out;
}

// 规则共用一张表。修改、脚本同步和失败回滚必须按顺序完成。
let ruleChain = Promise.resolve();
function ruleTransaction(task) {
  const operation = ruleChain.then(task);
  ruleChain = operation.catch(() => {});
  return operation;
}

async function setRule({host, rule: input, tabId, expectedUrl}, sender) {
  const cleanHost = String(host || '').toLowerCase().trim();
  if (!/^[a-z0-9.-]{3,253}$/.test(cleanHost)) {
    throw new AppError('BAD_HOST', '站点域名不合法');
  }
  const rule = normalizeSiteRule(input);
  if (input?.auto) {
    const settings = rule?.origin && await settingsForPage(rule.origin);
    if (!rule?.origin || hostFromUrl(rule.origin) !== cleanHost ||
        !allowsAuto(rule, rule.origin, settings)) {
      throw new AppError('PRIVACY_CHANGED', '引擎或站点已变化，请确认当前接收方后重新授权。');
    }
    if (!(await hasOrigin(rule.origin))) throw new AppError('NEED_ORIGIN', '浏览器没有授予该站点权限');
  }
  const rules = await getRules();
  const previous = rules[cleanHost];
  // 设置页能独立管理站点。弹窗和侧栏须核对操作时的实际标签页。
  if (new URL(sender.url).pathname !== '/options.html' || tabId !== undefined || expectedUrl !== undefined) {
    if (!Number.isInteger(tabId) || !expectedUrl) throw new AppError('BAD_TAB', '请重新打开当前页面。');
    const tab = await regionTab(tabId, expectedUrl);
    const origin = rule?.auto ? rule.origin : previous?.origin;
    if (tab.incognito) throw new AppError('FORBIDDEN', '无痕窗口不能更改自动翻译规则。');
    if (hostFromUrl(tab.url) !== cleanHost || (origin && origin !== new URL(tab.url).origin)) {
      throw new AppError('BAD_TAB', '站点已变化，请重新确认。');
    }
  }
  if (!rule || (!rule.auto && !rule.mode && !rule.targetLang)) delete rules[cleanHost];
  else rules[cleanHost] = rule;
  await chrome.storage.local.set({ [STORE.rules]: rules });
  let unregisterFailed = false;
  try {
    await syncAutoScript(cleanHost, rules[cleanHost]);
  } catch (error) {
    if (rule?.auto) {
      if (previous) rules[cleanHost] = previous;
      else delete rules[cleanHost];
      await chrome.storage.local.set({ [STORE.rules]: rules });
      if (previous?.auto) await syncAutoScript(cleanHost, previous);
      throw error;
    }
    // 脚本注销失败也要停用旧任务并释放可选权限。
    unregisterFailed = true;
  }
  if (previous?.auto) {
    const settings = await getSettings();
    for (const tab of await chrome.tabs.query({})) {
      if (!tab.id || hostFromUrl(tab.url) !== cleanHost) continue;
      await invalidateTab(tab.id);
      if (!rule?.auto && !settings.residentAccess) await setPageTools(tab.id, false, settings).catch(() => {});
    }
    if (!rule?.auto && previous.origin) {
      const site = originPattern(previous.origin);
      // 站点也可能是当前模型的接口，保留仍在使用的授权。
      if (site !== originPattern(settings.baseUrl) && !Object.values(rules).some(r => originPattern(r.baseUrl) === site)) {
        await releaseOptionalOrigins([site]);
      }
    }
  }
  if (unregisterFailed) throw new AppError('SCRIPT_REMOVE_FAILED', '规则已停用，脚本未能注销。请重试。');
  return rules;
}

/* 权限与注入 */

async function verifyRunIntent(msg, sender, settings) {
  if ((msg.provider !== undefined && msg.provider !== settings.provider) ||
      (msg.baseUrl !== undefined && msg.baseUrl !== settings.baseUrl)) {
    throw new AppError('PRIVACY_CHANGED', '翻译引擎或接口已更改，请核对后再开始。');
  }
  if (msg.auto === true) {
    if (msg.scope !== undefined && msg.scope !== 'main') {
      throw new AppError('PRIVACY_CHANGED', '站点自动翻译仅限正文。');
    }
    const rule = (await getRules())[hostFromUrl(sender.url)];
    if (!allowsAuto(rule, sender.url, settings) || !(await hasOrigin(sender.url))) {
      throw new AppError('PRIVACY_CHANGED', '此站点未授权当前翻译引擎，自动翻译已暂停。');
    }
  }
}

const RESIDENT_ID = 'byok-resident';
async function unregisterResidentScripts() {
  const existing = await chrome.scripting.getRegisteredContentScripts();
  if (existing.some(s => s.id === RESIDENT_ID)) {
    await chrome.scripting.unregisterContentScripts({ ids: [RESIDENT_ID] });
  }
}

async function registerResidentScripts() {
  if (!(await chrome.permissions.contains({ origins: ALL_SITES }))) {
    throw new AppError('NEED_ORIGIN', '尚未获得全站权限，仍可从扩展图标手动翻译。');
  }
  await unregisterResidentScripts();
  await chrome.scripting.registerContentScripts([{
    id: RESIDENT_ID,
    matches: ALL_SITES,
    js: ['lib/term-tokens.js', 'ball.js', 'selection.js'],
    runAt: 'document_idle',
    allFrames: false,
    persistAcrossSessions: true
  }]);
}

async function setPageTools(id, enabled, settings) {
  const onlineDictionary = await dictionaryEnabled(id, settings);
  await Promise.all([
    chrome.tabs.sendMessage(id, {type: 'byok:selection-enabled', enabled, onlineDictionary}),
    chrome.tabs.sendMessage(id, {type: 'byok:floating-ball', enabled: enabled && settings.floatingBall, onlineDictionary})
  ]);
}

async function notifyResidentTabs(enabled, settings) {
  const tabs = await chrome.tabs.query({});
  await Promise.allSettled(tabs.filter(tab => tab.id).map(({id}) => setPageTools(id, enabled, settings)));
}

async function releaseOptionalOrigins(patterns) {
  if (!chrome.permissions.remove) return;
  const required = new Set(chrome.runtime.getManifest?.().host_permissions || []);
  const granted = chrome.permissions.getAll
    ? (await chrome.permissions.getAll()).origins || []
    : await chrome.permissions.contains({origins: ALL_SITES}) ? ALL_SITES : [];
  const origins = granted.filter(p => !required.has(p) && (!patterns || patterns.includes(p)));
  if (origins.length) await chrome.permissions.remove({ origins });
}

async function disableResidentAccess(clearAll = false) {
  await unregisterResidentScripts();
  await releaseOptionalOrigins(clearAll ? undefined : ALL_SITES);
}

chrome.permissions.onRemoved?.addListener(async ({origins}) => {
  if (!origins?.length || clearingData) return;
  await invalidateAll();
  if (clearingData) return;
  const settings = await getSettings();
  if (settings.residentAccess && !(await chrome.permissions.contains({origins: ALL_SITES}))) {
    await unregisterResidentScripts();
    if (clearingData) return;
    await saveSettings({ residentAccess: false });
    await notifyResidentTabs(false, settings);
  }
  await ruleTransaction(syncAllAutoScripts);
});

async function hasOrigin(url) {
  const pattern = originPattern(url);
  if (!pattern) return false;
  try {
    return await chrome.permissions.contains({ origins: [pattern] });
  } catch {
    return false;
  }
}

async function probeTab(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'byok:ping' });
    return res && res.ok ? res : null;
  } catch {
    return null;
  }
}

async function pingTab(tabId) {
  return !!(await probeTab(tabId));
}

async function ensureInjected(tabId) {
  if (await pingTab(tabId)) return true;
  await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
  await chrome.scripting.executeScript({ target: { tabId }, files: PAGE_SCRIPTS });
  for (let i = 0; i < 10; i++) {
    if (await pingTab(tabId)) return true;
    await sleep(60);
  }
  return false;
}

async function stopTabTranslation(tabId) {
  // 页面可能已经无响应，后台先撤销整页轮次，不等待内容脚本再发 cancel。
  await dropRun(tabId, undefined, { pageOnly: true });
  await endPicker(tabId);
  await notifyTab(tabId, 'byok:stop');
  return { ok: true, active: false };
}

async function broadcastFloatingBall(settings) {
  const enabled = settings.floatingBall !== false;
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab || !tab.id) continue;
      const onlineDictionary = await dictionaryEnabled(tab.id, settings);
      chrome.tabs.sendMessage(tab.id, { type: 'byok:floating-ball', enabled, onlineDictionary }).catch(() => {});
    }
  } catch {
    /* 没有可发送的标签页时忽略 */
  }
}

async function preparePage(tabId) {
  try {
    if (!(await ensureInjected(tabId))) {
      throw new AppError('INJECT_FAILED', '页面还没准备好，刷新后再试');
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('INJECT_FAILED', '无法在当前页面启动翻译，请检查此站点的访问权限，或刷新后从扩展图标重试。');
  }
  // 已注入过的标签页在撤销常驻权限后仍可通过用户手动操作恢复。
  await setPageTools(tabId, true, await getSettings()).catch(() => {});
}

const ticketKey = tabId => 'byok.picker.' + tabId;
const pickerPauses = new Map();
const PICKER_TTL = 10 * 60 * 1000;

function pickerFor(tabId, documentId) {
  const picker = pickerPauses.get(tabId);
  if (picker?.documentId && documentId && picker.documentId !== documentId) return null;
  return picker;
}

function endPicker(tabId, ticket) {
  return runTransaction(async () => {
    const key = ticketKey(tabId);
    if (ticket && (await readSession(key, null))?.ticket !== ticket) return;
    await chrome.storage.session.remove(key);
    if (!ticket || pickerPauses.get(tabId)?.ticket === ticket) pickerPauses.delete(tabId);
  });
}

async function regionTab(tabId, expectedUrl) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab?.url || !/^https?:\/\//i.test(tab.url) || tab.url !== expectedUrl) {
    throw new AppError('BAD_TAB', '页面已变化，请重新选择。');
  }
  return tab;
}

// 只按真实页面来源读取站点偏好。无痕窗口沿用接收方限制，不使用记忆。
async function readingForPage(sender) {
  const {include,exclude,revision,days,memoryRevision} = await readSite(new URL(sender.url).origin);
  return {include,exclude,revision,days:sender.tab.incognito ? 0 : days,
    memoryRevision:sender.tab.incognito ? '' : memoryRevision};
}

function engineInfo(settings) {
  const {provider,baseUrl,model} = settings;
  return {id:provider,label:getProvider(provider).label,baseUrl,model};
}

async function availableBindings(defaults) {
  const engines = await Promise.all(PROVIDERS.filter(p => !p.local).map(async ({id}) => {
    try {
      return engineInfo((await paragraphEngine(defaults,id)).settings);
    } catch {
      return null;
    }
  }));
  return engines.filter(Boolean);
}

async function effectiveSettings(defaults, policy) {
  const settings = resolveSiteEngine(defaults,policy);
  if (!settings) throw new AppError('PRIVACY_CHANGED','本站接口已变化，请重新选择引擎。');
  if (policy.mode === 'local') return {...settings,localOnly:true,onlineDictionary:false};
  if (policy.mode === 'bound') {
    try {
      await paragraphEngine(settings,settings.provider);
    } catch {
      throw new AppError('PRIVACY_CHANGED','本站引擎的权限或密钥已失效，请重新授权或更换引擎。');
    }
  }
  return settings;
}

async function settingsForPage(url) {
  const {policy} = await readPolicy(new URL(url).origin);
  return effectiveSettings(await getSettings(),policy);
}

async function dictionaryEnabled(id,settings) {
  if (!settings.onlineDictionary) return false;
  try {
    return (await settingsForPage((await chrome.tabs.get(id)).url)).onlineDictionary;
  } catch {
    return false;
  }
}

// 策略切换与轮次创建共用队列。等待发送的任务也必须重新核对策略。
async function changeEngine(getTab,msg) {
  const affected = await runTransaction(async () => {
    const tab = await getTab();
    const origin = new URL(tab.url).origin;
    const policy = {mode:msg.mode};
    if (msg.mode === 'bound') {
      const engines = await availableBindings(await getSettings());
      const engine = engines.find(e => e.id === msg.provider && e.baseUrl === msg.baseUrl && e.model === msg.model);
      if (!engine) throw new AppError('PRIVACY_CHANGED','接收方或权限已变化，请重新选择。');
      Object.assign(policy,{provider:engine.id,baseUrl:engine.baseUrl,model:engine.model});
    }
    const session = chrome.storage.session;
    const keys = session.getKeys ? await session.getKeys() : Object.keys(await session.get(null));
    const records = await session.get(keys.filter(k=>k.startsWith(STORE.runsPrefix) || k.startsWith('byok.picker.')));
    const matching = Object.keys(records).filter(k=>records[k]?.origin === origin);
    const ids = new Set([tab.id,...matching.map(k=>Number(k.split('.').at(-1)))]);
    for (const other of await chrome.tabs.query({})) {
      if (other.id && other.url && URL.canParse(other.url) && new URL(other.url).origin === origin) ids.add(other.id);
    }
    await regionTab(tab.id,msg.expectedUrl);
    if (policy.mode === 'inherit') {
      const current = await getSettings();
      if (current.provider !== msg.provider || current.baseUrl !== msg.baseUrl || current.model !== msg.model) {
        throw new AppError('PRIVACY_CHANGED','默认引擎已变化，请重新确认接收方。');
      }
    }
    await setSiteEngine(origin,policy);
    for (const id of ids) {
      cancelToken(id);
      pickerPauses.delete(id);
      previews.delete(id);
    }
    if (matching.length) await session.remove(matching);
    return ids;
  });
  const onlineDictionary = await dictionaryEnabled(msg.tabId,await getSettings());
  await Promise.allSettled([...affected].flatMap(id => [
    notifyTab(id,'byok:stop'),notifyTab(id,'byok:reset-selection'),
    chrome.tabs.sendMessage(id,{type:'byok:dictionary-policy',onlineDictionary})
  ]));
  return {ok:true};
}

// 切换期限和删除与所有读写串行。旧轮次永远不能借用新授权。
let memoryChain = Promise.resolve();
function memoryTransaction(task) {
  const result = memoryChain.then(task);
  memoryChain = result.catch(()=>{});
  return result;
}

async function eraseMemory(origin) {
  if (!await clearMemory(origin)) {
    throw new AppError('MEMORY_CLEAR_FAILED','记忆已停用，但删除失败。请再次清除。');
  }
}

async function changeSite(msg) {
  if (msg.type === 'byok:clear-memory' && msg.tabId === undefined) {
    return memoryTransaction(async () => {
      await revokeAllMemory();
      await eraseMemory();
      return {ok:true};
    });
  }
  if (!Number.isInteger(msg.tabId)) throw new AppError('BAD_TAB','请选择当前网页。');
  const getTab = async () => {
    const tab = await regionTab(msg.tabId,msg.expectedUrl);
    if (tab.incognito) throw new AppError('FORBIDDEN','无痕窗口不能修改本站设置。');
    return tab;
  };
  if (msg.type === 'byok:set-site-engine') return changeEngine(getTab,msg);
  const days = msg.type === 'byok:clear-memory' ? 0 : msg.days;
  if (!Number.isInteger(days) || days < 0 || days > 30) throw new AppError('BAD_DAYS','保留天数应为 1 到 30 的整数。');
  return memoryTransaction(async () => {
    const tab = await getTab();
    const origin = new URL(tab.url).origin;
    const previous = await readPolicy(origin);
    if (msg.expectedRevision !== undefined && previous.memoryRevision !== msg.expectedRevision) {
      throw new AppError('PRIVACY_CHANGED','本站记忆已更新，请核对后再操作。');
    }
    await regionTab(tab.id,msg.expectedUrl);
    if (days && days === previous.days) return {ok:true};
    // 换期限时先删除旧记录，不能延长用户先前同意的保存期。
    if (!days || previous.days) {
      await setMemoryDays(origin,0);
      await eraseMemory(origin);
    }
    if (days) await setMemoryDays(origin,days);
    return {ok:true};
  });
}

function pageMemory(msg,sender) {
  const {texts,translations,sourceLang,runToken} = msg;
  const write = msg.type === 'byok:memory-write';
  if (!Array.isArray(texts) || !texts.length || texts.length > MAX_ITEMS ||
      texts.some(t=>typeof t !== 'string' || !t || t.length > 6000) ||
      typeof sourceLang !== 'string' || sourceLang.length > 32 ||
      (write && (!Array.isArray(translations) || translations.length !== texts.length))) {
    throw new AppError('FORBIDDEN','记忆参数无效。');
  }
  return withTask(sender.tab.id,runToken,signal=>memoryTransaction(async () => {
    const current = async () => {
      const run = await runTransaction(()=>loadRun(sender,runToken,signal));
      if (run.incognito || sender.tab.incognito || !run.days || !run.memoryRevision ||
          run.targetLang !== msg.targetLang || run.termsRevision !== msg.termsRevision) return null;
      const site = await readPolicy(run.origin);
      if (site.days !== run.days || site.memoryRevision !== run.memoryRevision) return null;
      const settings = await settingsForPage(sender.url);
      if (invalidatesRuns(run.settings,settings) || settings.model !== run.settings.model ||
          settings.masking !== run.settings.masking) return null;
      checkCancelled(signal);
      return run;
    };
    const run = await current();
    if (!run) return {ok:true,hits:[],written:0};
    const {provider,baseUrl,model,masking} = run.settings;
    const scope = {origin:run.origin,days:run.days,memoryRevision:run.memoryRevision,incognito:false,
      sourceLang,targetLang:run.targetLang,provider,baseUrl,model,masking,
      glossaryRevision:run.termsRevision || '',presets:run.glossary?.presets || []};
    if (write) return {ok:true,written:await writeMemory(scope,texts,translations,signal)};
    const hits = await readMemory(scope,texts);
    return {ok:true,hits:await current() ? hits : []};
  }));
}

async function pickRegion(tabId, options) {
  const tab = await regionTab(tabId, options.expectedUrl);
  const ticket = crypto.randomUUID();
  const persistent = !tab.incognito && !options.paragraph;
  const at = Date.now();
  pickerPauses.set(tabId,{ticket,at});
  try {
    await preparePage(tabId);
    const [doc] = await chrome.scripting.executeScript({
      target:{tabId}, func:url => location.href === url, args:[tab.url]
    });
    await runTransaction(() => {
      const picker = pickerPauses.get(tabId);
      if (!doc?.result || !doc.documentId || picker?.ticket !== ticket) {
        throw new AppError('BAD_TAB','页面已变化，请重新选择。');
      }
      picker.documentId = doc.documentId;
      return chrome.storage.session.set({
        [ticketKey(tabId)]: { ticket, origin:new URL(tab.url).origin, at, persistent, documentId:doc.documentId }
      });
    });
    const result = await chrome.tabs.sendMessage(tabId, {
      type: 'byok:pick-region', ticket, persistent, paragraph: !!options.paragraph, context: !!options.context,
      expectedUrl: options.expectedUrl, expectedProvider: options.expectedProvider,
      expectedBaseUrl: options.expectedBaseUrl, targetLang: options.targetLang, mode: options.mode
    }, {documentId:doc.documentId});
    if (!result?.ok) throw new AppError('PICK_FAILED',result?.error || '请刷新后重新选取。');
    return result;
  } catch (error) {
    if (pickerPauses.get(tabId)?.ticket === ticket) await endPicker(tabId);
    throw error;
  }
}

// 修改和启动共用事务队列，防止旧范围的分片在保存后继续发送。
async function updateRegions(tab, msg, reset = false, documentId) {
  if (tab.incognito) throw new AppError('FORBIDDEN', '无痕窗口只支持本次选择。');
  const origin = new URL(tab.url).origin;
  const stopped = await runTransaction(async () => {
    if (!reset) {
      const key = ticketKey(tab.id);
      const saved = await readSession(key, null);
      if (!msg.ticket || saved?.ticket !== msg.ticket || saved.origin !== origin || !saved.persistent ||
          saved.documentId !== documentId || Date.now() - saved.at > PICKER_TTL ||
          !['include','exclude'].includes(msg.action)) {
        throw new AppError('FORBIDDEN', '请重新选择区域。');
      }
    }
    const session = chrome.storage.session;
    const keys = session.getKeys ? await session.getKeys() : Object.keys(await session.get(null));
    const runs = await session.get(keys.filter(key => key.startsWith(STORE.runsPrefix) || key.startsWith('byok.picker.')));
    const affected = Object.entries(runs).filter(([,run]) => run?.origin === origin);
    await writeSite(origin, reset ? 'reset' : msg.action, msg.selector);
    const ids = affected.map(([key]) => Number(key.split('.').at(-1)));
    for (const id of ids) {
      cancelToken(id, undefined, {pageOnly:true});
      pickerPauses.delete(id);
    }
    if (affected.length) await session.remove(affected.map(([key]) => key));
    return new Set([tab.id, ...ids]);
  });
  await Promise.all([...stopped].map(id => notifyTab(id, 'byok:stop')));
  return { ok:true };
}

async function startTabTranslation(tabId, options = {}) {
  await preparePage(tabId);
  const res = await chrome.tabs.sendMessage(tabId, {
    type: 'byok:start',
    scope: options.scope || 'main',
    expectedUrl: options.expectedUrl,
    expectedRunToken: options.expectedRunToken,
    expectedProvider: options.expectedProvider,
    expectedBaseUrl: options.expectedBaseUrl,
    mode: options.mode,
    targetLang: options.targetLang
  });
  if (res && res.ok === false) {
    throw new AppError(res.code || 'START_FAILED', res.error || '页面没有开始翻译，稍后重试');
  }
  return { ok: true, active: true, result: res };
}

async function toggleTabTranslation(tabId, action, options = {}) {
  return action === 'stop'
    ? stopTabTranslation(tabId)
    : startTabTranslation(tabId, options);
}

async function toggleTabMode(tabId) {
  const probe = await probeTab(tabId);
  if (probe?.active) await notifyTab(tabId, 'byok:toggle-mode');
}

function autoScriptId(host) {
  return 'byok-auto-' + host;
}

async function syncAutoScript(host, rule) {
  const id = autoScriptId(host);
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [id] });
  if (registered.some(script => script.id === id)) {
    await chrome.scripting.unregisterContentScripts({ ids: [id] });
  }
  if (!rule || !rule.auto) return;

  // Chrome match pattern 不区分端口，实际启动还会核对 sender.url 的完整 origin。
  const candidates = rule.origin ? [originPattern(rule.origin)] : [`https://${host}/*`, `http://${host}/*`];
  const matches = [];
  for (const pattern of candidates) {
    if (await chrome.permissions.contains({ origins: [pattern] })) matches.push(pattern);
  }
  if (!matches.length) return;

  await chrome.scripting.registerContentScripts([
    {
      id,
      matches,
      js: PAGE_SCRIPTS,
      css: ['content.css'],
      runAt: 'document_idle',
      allFrames: false,
      persistAcrossSessions: true
    }
  ]);
}

async function syncAllAutoScripts() {
  // 升级时清除旧版基于截断域名生成的注册项，避免重复注入和域名冲突。
  const existing = await chrome.scripting.getRegisteredContentScripts();
  const ids = existing.filter(s => s.id.startsWith('byok-auto-')).map(s => s.id);
  if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
  const rules = await getRules();
  for (const [host, rule] of Object.entries(rules)) {
    if (!rule.auto) continue;
    try {
      await syncAutoScript(host, rule);
    } catch {
      /* 单个站点失败不影响其他站点 */
    }
  }
}

/* 模型调用 */

function mapHttpError(status) {
  if (status === 401 || status === 403) return '密钥无效、已过期，或没有该模型的权限';
  if (status === 404) return '接口地址或模型名不存在，检查设置里的 Base URL 与模型';
  if (status === 400) return '请求被拒绝（参数或模型不支持），可尝试换模型';
  if (status === 413) return '请求过大，请调低单次字符上限';
  if (status === 429) return '请求过多或额度不足，请稍后重试或更换引擎';
  if (status >= 500) return '提供商服务异常（' + status + '），稍后重试';
  return '请求失败（HTTP ' + status + '）';
}

function extractContent(data) {
  const message = data && data.choices && data.choices[0] && data.choices[0].message;
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

async function callModel({ settings, key, messages, maxTokens, jsonMode, signal, beforeSend }) {
  const logModel = debug.capture();
  const provider = getProvider(settings.provider);
  const useJson = !!(jsonMode && provider.jsonMode);

  const once = async (withJsonMode) => {
    checkCancelled(signal);
    const req = buildChatRequest({
      baseUrl: settings.baseUrl,
      model: settings.model,
      key,
      messages,
      maxTokens,
      jsonMode: withJsonMode
    });
    const invalid = await beforeSend?.();
    if (invalid?.size) return {invalid};
    checkCancelled(signal);
    const controller = new AbortController();
    const onCancel = () => controller.abort();
    if (signal) signal.addEventListener('abort', onCancel, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, settings.timeoutMs);
    const logExchange = captureExchange(settings);
    const requestForLog = {
      method: 'POST',
      url: req.url,
      headers: req.headers,
      body: JSON.stringify(req.body)
    };
    try {
      const resp = await fetch(req.url, {
        method: 'POST',
        headers: req.headers,
        body: requestForLog.body,
        signal: controller.signal,
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        // 不跟随重定向，避免把正文转发到其他地址。
        redirect: 'error'
      });
      checkCancelled(signal);
      const text = await resp.text();
      checkCancelled(signal);
      logExchange({
        providerId: provider.id,
        request: requestForLog,
        response: { status: resp.status, headers: resp.headers, body: text },
        code: resp.ok ? 'OK' : 'HTTP_' + resp.status
      });
      return { resp, text };
    } catch (error) {
      checkCancelled(signal);
      logExchange({
        providerId: provider.id,
        request: requestForLog,
        response: {
          error: timedOut ? 'TIMEOUT' : signal && signal.aborted ? 'CANCELLED' : 'NETWORK'
        }
      });
      throw error;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onCancel);
    }
  };

  let result;
  try {
    result = await once(useJson);
    if (result.invalid) return result;
    if (!result.resp.ok && result.resp.status === 400 && useJson) {
      // 部分兼容接口不认 response_format，去掉参数再试一次
      result = await once(false);
    }
    if (result.invalid || result.resp.ok) return result;

    if (result.resp.status === 429 || result.resp.status >= 500) {
      logModel({
        module: 'provider',
        event: 'retry',
        provider: provider.id,
        model: settings.model,
        host: hostFromUrl(settings.baseUrl),
        code: 'HTTP_' + result.resp.status
      });
      await sleep(900 + Math.random() * 500);
      result = await once(false);
      if (result.invalid || result.resp.ok) return result;
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (signal && signal.aborted) throw new AppError('CANCELLED', '翻译已取消');
    if (error && error.name === 'AbortError') {
      throw new AppError('TIMEOUT', `请求超时（${Math.round(settings.timeoutMs / 1000)} 秒）`);
    }
    throw new AppError(
      'NETWORK',
      `无法连接 ${hostFromUrl(settings.baseUrl) || '接口'}。请检查地址和服务状态，接口不能重定向。`
    );
  }

  if (signal && signal.aborted) throw new AppError('CANCELLED', '翻译已取消');
  throw new AppError('HTTP_' + result.resp.status, mapHttpError(result.resp.status));
}

/* 翻译主流程 */

function sanitizeItems(raw) {
  const list = Array.isArray(raw) ? raw.slice(0, MAX_ITEMS) : [];
  return list
    .map((item) => ({
      id: String((item && item.id) || '').slice(0, 64),
      text: String((item && item.text) || '').slice(0, 6000)
    }))
    .filter((item) => item.id && item.text.trim());
}

// 用会话存储保存轮次和预算。只串行读写存储，避免重启后重复计费。
const RUN_TTL = 30 * 60 * 1000;
const runKey = (tabId) => STORE.runsPrefix + tabId;
let runChain = Promise.resolve();
let invalidations = 0;
let clearingData = false;
const tabControllers = new Map();

function runTransaction(task) {
  const result = runChain.then(task);
  runChain = result.catch(() => {});
  return result;
}

async function readSession(key, fallback) {
  try {
    const bag = await chrome.storage.session.get(key);
    return bag && key in bag ? bag[key] : fallback;
  } catch {
    return fallback;
  }
}

function checkCancelled(signal) {
  if (signal?.aborted || clearingData || invalidations) throw new AppError('CANCELLED', '翻译已取消');
}

/* 在第一次 await 前登记，涵盖等候设置、权限和传统翻译串行队列的阶段。 */
async function withTask(tabId, token, task) {
  const controller = new AbortController();
  checkCancelled(controller.signal);
  addController(tabId, token, controller);
  try {
    const result = await task(controller.signal);
    checkCancelled(controller.signal);
    return result;
  } catch (error) {
    checkCancelled(controller.signal);
    throw error;
  } finally {
    dropController(tabId, controller);
  }
}

function dropRun(tabId, token, options) {
  cancelToken(tabId, token, options);
  return runTransaction(async () => {
    const key = runKey(tabId);
    if (token && (await chrome.storage.session.get(key))[key]?.token !== token) return;
    await chrome.storage.session.remove(key);
  });
}

async function notifyTab(tabId, type) {
  try {
    await chrome.tabs.sendMessage(tabId, { type });
  } catch {
    // 标签页已关闭、未注入或已导航。
  }
}

async function invalidateTab(tabId) {
  await dropRun(tabId);
  await Promise.all([notifyTab(tabId, 'byok:stop'), notifyTab(tabId, 'byok:reset-selection')]);
}

async function invalidateAll() {
  invalidations++;
  try {
    const affected = new Set(tabControllers.keys());
    for (const tabId of affected) cancelToken(tabId);
    await runTransaction(async () => {
      const area = chrome.storage.session;
      const keys = area.getKeys ? await area.getKeys() : Object.keys(await area.get(null));
      const runs = keys.filter(k => k.startsWith(STORE.runsPrefix));
      for (const key of runs) affected.add(Number(key.slice(STORE.runsPrefix.length)));
      if (runs.length) await area.remove(runs);
    });
    // 纯本地划词没有后台请求，也要撤下旧卡片。
    for (const { id } of await chrome.tabs.query({})) if (id) affected.add(id);
    await Promise.all([...affected].filter(Boolean).flatMap(tabId => [
      notifyTab(tabId, 'byok:stop'), notifyTab(tabId, 'byok:reset-selection')
    ]));
  } finally {
    invalidations--;
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  previews.delete(tabId);
  void dropRun(tabId).catch(() => {});
  void endPicker(tabId).catch(() => {});
});

function invalidatesRuns(before, current) {
  return before.provider !== current.provider || before.baseUrl !== current.baseUrl ||
    (before.tencentUrlText && !current.tencentUrlText) || (!before.masking && current.masking) ||
    (before.onlineDictionary && !current.onlineDictionary) || (before.remoteContext && !current.remoteContext) ||
    current.pageCharBudget < before.pageCharBudget;
}

async function beginRun(tabId, msg, sender) {
  const token = 'r' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
  return withTask(tabId, token, async (signal) => {
    const settings = await settingsForPage(sender.url);
    await verifyRunIntent(msg, sender, settings);
    // 仅保存本轮目标语言的词条，避免滚动到后文时同一个词突然换了译法。
    const origin = new URL(sender.url).origin;
    const targetLang = msg.targetLang || settings.targetLang;
    const book = await getGlossary();
    const glossary = glossaryFor(book, targetLang, origin);
    await ensureDebugConfigured();
    const reading = await runTransaction(async () => {
      const key = runKey(tabId);
      const previous = await readSession(key, null);
      const site = await readingForPage(sender);
      const current = await settingsForPage(sender.url);
      if (invalidatesRuns(settings,current) || settings.localOnly !== current.localOnly) throw expiredPreview();
      if (msg.readingRevision !== undefined && msg.readingRevision !== site.revision) {
        throw new AppError('PRIVACY_CHANGED', '本站区域规则已变化，请重新开始。');
      }
      checkCancelled(signal);
      if (previous?.token) cancelToken(tabId, previous.token);
      await chrome.storage.session.set({
        [key]: { token, settings, glossary, termsRevision:book.revision, targetLang, origin,
          memoryRevision:site.memoryRevision, days:site.days, incognito:!!sender.tab.incognito,
          at: Date.now(), spent: 0, remoteRequests:0, precisionChars:0, auto: msg.auto === true, documentId: sender.documentId || '' }
      });
      return site;
    });
    checkCancelled(signal);
    debugLog({
      module: 'run',
      event: 'begin',
      provider: settings.provider,
      model: settings.model,
      host: hostFromUrl(settings.baseUrl)
    });
    return { ok: true, runToken: token, settings, reading, hasGlossary: !!glossary, termsRevision:book.revision };
  });
}

// 分片和重试都要校验轮次并预扣字数。记录失效时停止。
async function loadRun(sender, token, signal, chars = 0, quiet = false) {
  const key = runKey(sender.tab.id);
  const saved = await readSession(key, null);
  checkCancelled(signal);
  if (!token || !saved?.settings || saved.token !== token ||
      (saved.origin && saved.origin !== new URL(sender.url).origin) ||
      (saved.documentId && saved.documentId !== sender.documentId)) {
    if (!quiet) debugLog({ module: 'ttl', event: 'missing', code: 'RUN_EXPIRED' });
    throw new AppError('RUN_EXPIRED', '本页翻译已结束，请重新翻译');
  }
  const now = Date.now();
  // 内置翻译只在本机查词，不会像外部请求一样续期。
  if (!saved.at || (saved.settings.provider !== 'local' && now - saved.at >= RUN_TTL)) {
    await chrome.storage.session.remove(key);
    if (!quiet) debugLog({ module: 'ttl', event: 'expired', code: 'RUN_EXPIRED' });
    throw new AppError('RUN_EXPIRED', '本页已闲置 30 分钟，请重新翻译');
  }
  if (chars) {
    const spent = saved.spent + chars;
    if (!Number.isSafeInteger(saved.spent) || saved.spent < 0 || !Number.isSafeInteger(saved.settings.pageCharBudget)) {
      throw new AppError('RUN_EXPIRED', '预算记录已失效，请重新点击开始翻译');
    }
    if (spent > saved.settings.pageCharBudget) {
      throw new AppError('PAGE_BUDGET', '剩余字符额度不足，本页已停止翻译。');
    }
    const remoteRequests = (saved.remoteRequests || 0) + 1;
    await chrome.storage.session.set({ [key]: { ...saved, spent, remoteRequests, at: now } });
  }
  return saved;
}

function addController(tabId, token, controller) {
  let list = tabControllers.get(tabId);
  if (!list) {
    list = [];
    tabControllers.set(tabId, list);
  }
  list.push({ token, controller });
}

function dropController(tabId, controller) {
  const list = tabControllers.get(tabId);
  if (!list) return;
  const index = list.findIndex((item) => item.controller === controller);
  if (index >= 0) list.splice(index, 1);
  if (!list.length) tabControllers.delete(tabId);
}

// 按轮次取消，避免中断刚开始的新任务。
function cancelToken(tabId, token, { pageOnly = false } = {}) {
  const list = tabControllers.get(tabId);
  if (!list) return;
  for (const item of [...list]) {
    if (pageOnly && (item.token.startsWith('selection:') || item.token === 'test')) continue;
    if (!token || item.token === token) {
      item.controller.abort();
      const index = list.indexOf(item);
      if (index >= 0) list.splice(index, 1);
    }
  }
  if (!list.length) tabControllers.delete(tabId);
}

function selectionToken(msg) {
  return 'selection:' + String(msg.selectionId || '').slice(0, 100);
}

function prepareTerms(items, glossary, targetLang) {
  const match = glossary && createGlossaryMatcher(glossary, targetLang);
  return items.map(({id, text}) => {
    if (!match) return { id, text, terms: [], direct: null };
    try {
      return { id, ...match(text) };
    } catch (error) {
      throw new AppError(error.code === 'GLOSSARY_LIMIT' ? error.code : 'GLOSSARY_INVALID',
        '这段文字无法安全应用术语，请缩短文本或检查术语库。');
    }
  });
}

// 只在用户点击更新时替换本轮词表。后台比较两次实际命中，页面只拿到变化的索引。
function refreshTerms(msg, sender) {
  const {texts,runToken,targetLang} = msg;
  if (!Array.isArray(texts) || texts.some(text => typeof text !== 'string' || text.length > 6000)) {
    throw new AppError('BAD_PARAGRAPH','段落格式无效。');
  }
  return runTransaction(async () => {
    const run = await loadRun(sender,runToken);
    if (run.targetLang !== targetLang) throw expiredPreview();
    const book = await getGlossary();
    const glossary = glossaryFor(book,targetLang,run.origin);
    const oldMatch = createGlossaryMatcher(run.glossary,targetLang);
    const newMatch = createGlossaryMatcher(glossary,targetLang);
    const provider = getProvider(run.settings.provider);
    const mask = run.settings.masking && !provider.local && !provider.classic;
    const changed = [];
    for (const [index,original] of texts.entries()) {
      const text = mask ? maskItems([{text:original}]).items[0].text : original;
      if (JSON.stringify(oldMatch(text)) !== JSON.stringify(newMatch(text))) changed.push(index);
    }
    checkCancelled();
    await chrome.storage.session.set({ [runKey(sender.tab.id)]: {...run,glossary,termsRevision:book.revision} });
    return {ok:true,changed,hasGlossary:!!glossary,termsRevision:book.revision};
  });
}

// Chrome 模型在网页的隔离环境中运行。只返回本批文字命中的词条。
function prepareLocalTerms(msg, sender) {
  const quick = msg.quick === true;
  const token = quick ? selectionToken(msg) : msg.runToken;
  return withTask(sender.tab.id, token, async signal => {
    const items = sanitizeItems(msg.items);
    if (!items.length || items.reduce((n, item) => n + item.text.length, 0) > MAX_TOTAL_CHARS) {
      throw new AppError('TOO_LARGE', '请分段翻译。');
    }
    let glossary;
    if (quick) {
      if (!msg.selectionId || items.length !== 1 || items[0].id !== 'selection' || items[0].text.length > 5000) {
        throw new AppError('FORBIDDEN', '只允许处理当前选区。');
      }
      glossary = glossaryFor(await getGlossary(), msg.targetLang, new URL(sender.url).origin);
    } else {
      const run = await runTransaction(() => loadRun(sender, token, signal));
      if (run.settings.provider !== 'local') throw new AppError('FORBIDDEN', '本轮未使用 Chrome 内置翻译。');
      glossary = run.glossary;
    }
    return { ok: true, items: prepareTerms(items, glossary, msg.targetLang) };
  });
}

// 原始 sender 是收到消息时的快照，重试时应确认该文档和本次操作仍在。
async function verifyDocument(sender,runToken,selectionId,segmentIds) {
  const response = sender.documentId && await chrome.tabs.sendMessage(sender.tab.id,{
    type:'byok:verify-document',runToken,selectionId,segmentIds
  },{documentId:sender.documentId}).catch(()=>null);
  if (!response?.ok || (runToken && !Array.isArray(response.approvedIds))) {
    throw new AppError('RUN_EXPIRED','页面或选区已变化，请重新开始。');
  }
  if (runToken) {
    const approved = new Set(response.approvedIds);
    return new Set(segmentIds.filter(id => !approved.has(id)));
  }
}

function translate(msg, sender, quick = false) {
  const tabId = sender.tab.id;
  const token = quick ? selectionToken(msg) : String(msg.runToken || '').slice(0, 64);
  return withTask(tabId, token, async (signal) => {
    const run = quick ? null : await runTransaction(() => loadRun(sender, token, signal));
    const base = run ? run.settings : await settingsForPage(sender.url);
    if (quick && (msg.defaultProvider !== base.provider || msg.engineBaseUrl !== base.baseUrl)) {
      throw new AppError('RUN_EXPIRED', '默认引擎或接口已变化，请重新划词');
    }
    const settings = quick && msg.provider ? settingsForEngine(base, msg.provider) : base;
    const beforeSend = async (chars,checkAccess,segmentIds) => {
      checkCancelled(signal);
      // 一个批次可能拆成多次实际请求。选区期间连下一片也要等待。
      const picking = () => run && pickerFor(tabId, sender.documentId);
      while (true) {
        while (picking()) {
          if (Date.now() - picking().at > PICKER_TTL) {
            throw new AppError('RUN_EXPIRED', '选区超时，请重新开始。');
          }
          await sleep(100);
          checkCancelled(signal);
        }
        // 页面可能被冻结。先等它答复，再复核凭据和预算，等待期间不占用跨标签页的存储队列。
        const removed = await verifyDocument(sender,run?.token,quick ? msg.selectionId : undefined,segmentIds);
        if (removed?.size) return removed;
        checkCancelled(signal);
        const current = await settingsForPage(sender.url);
        if (current.localOnly && settings.provider !== 'local') throw expiredPreview();
        if (invalidatesRuns(base, current)) throw new AppError('RUN_EXPIRED', '隐私设置或翻译引擎已变化，请重新开始');
        await checkAccess();
        if (run) {
          if (run.auto) await verifyRunIntent({ auto: true }, sender, current);
          const charged = await runTransaction(async () => {
            if (picking()) return false;
            const previous = await loadRun(sender, token, signal, chars);
            if (!picking()) return true;
            // 写入预算时打开了选区，先退回尚未发送的额度，恢复后逐段复核。
            await chrome.storage.session.set({ [runKey(tabId)]: previous });
            return false;
          });
          if (!charged) continue;
        }
        checkCancelled(signal);
        return;
      }
    };
    await ensureDebugConfigured();
    checkCancelled(signal);
    const glossary = quick ? glossaryFor(await getGlossary(), msg.targetLang || settings.targetLang, new URL(sender.url).origin) : run.glossary;
    const recordUsage = run && (data=>recordTokenUsage(sender,token,signal,settings.model,data));
    return translateItems(msg, settings, signal, beforeSend, quick, glossary,recordUsage);
  });
}

// 脱敏异常或检测到残留时停止发送。
function maskBatch(batch) {
  let masked;
  try {
    masked = maskItems(batch);
  } catch {
    throw new AppError('MASK_FAILED', '脱敏失败，已停止发送。请改用 Chrome 内置翻译。');
  }
  for (const item of masked.items) {
    const hits = findResidualSecrets(item.text);
    if (hits.length) {
      const kind = hits[0].kind;
      throw new AppError(
        'MASK_INCOMPLETE',
        `仍有未脱敏内容（${kind}），已停止发送。请改用 Chrome 内置翻译。`
      );
    }
  }
  return masked;
}

// 只累计服务实际返回、模型匹配的 token 数。任何一笔缺失时，本轮费用都显示未知。
async function recordTokenUsage(sender,token,signal,model,data) {
  const usage = data?.usage;
  const input = usage?.prompt_tokens, output = usage?.completion_tokens;
  if (data?.model !== model || !Number.isSafeInteger(input) || input <= 0 ||
      !Number.isSafeInteger(output) || output < 0 ||
      (usage.total_tokens !== undefined && usage.total_tokens !== input+output)) return;
  await runTransaction(async () => {
    const run = await loadRun(sender,token,signal);
    const prev = run.tokenUsage || {input:0,output:0,count:0};
    const tokenUsage = {input:prev.input+input,output:prev.output+output,count:prev.count+1};
    if (!Number.isSafeInteger(tokenUsage.input) || !Number.isSafeInteger(tokenUsage.output)) return;
    // 可选计价信息写入失败时保持费用未知，避免把成功的译文重发。
    await chrome.storage.session.set({[runKey(sender.tab.id)]:{...run,tokenUsage}}).catch(()=>{});
  });
}

async function translateItems(msg, settings, signal, beforeSend, quick, glossary,recordUsage) {
  const throwIfCancelled = () => checkCancelled(signal);
  if (getProvider(settings.provider).local) {
    throw new AppError('LOCAL_IN_CONTENT', 'Chrome 内置翻译应在当前网页运行');
  }
  const targetLang = TARGET_LANGS.some((l) => l.code === msg.targetLang)
    ? msg.targetLang
    : settings.targetLang;
  const items = sanitizeItems(msg.items);
  if (quick && !settings.remoteContext && items.some(i => i.id === 'ctx')) {
    throw new AppError('CONTEXT_DISABLED', '未允许向外部翻译服务发送上下文');
  }
  if (quick && items.some(i => i.id === 'selection' && i.text.length > 5000)) {
    throw new AppError('TOO_LARGE', '选区超过 5000 字，请分段翻译');
  }
  if (!items.length) throw new AppError('EMPTY', '没有需要翻译的文本');

  const totalChars = items.reduce((sum, item) => sum + item.text.length, 0);
  if (totalChars > MAX_TOTAL_CHARS) {
    throw new AppError('TOO_LARGE', '本批文本过多，请分批翻译');
  }

  // 查词的释义、例句和语境不套用用户术语。
  if (quick && !(items.length === 1 && items[0].id === 'selection')) glossary = null;
  if (!glossary) return translatePrepared(items, settings, targetLang, signal, beforeSend, {recordUsage});

  // 先脱敏，防止术语如 reader 把 reader@example.org 拆开而导致邮箱外发。
  const masked = settings.masking && !getProvider(settings.provider).classic ? maskBatch(items).items : items;
  const plans = prepareTerms(masked, glossary, targetLang);
  const pending = [];
  plans.forEach((plan, i) => {
    if (plan.direct === null) pending.push({
      id: plan.id, text: plan.text, maskedCount: masked[i].map?.size || 0, sourceChars: items[i].text.length
    });
  });
  throwIfCancelled();
  let response;
  try {
    response = pending.length
      ? await translatePrepared(pending, settings, targetLang, signal, beforeSend, {recordUsage})
      : { ok: true, meta: { provider: '术语库', masked: 0, requests: 0 }, items: [] };
  } catch (error) {
    // 服务故障时仍可展示本机匹配的译文，其余段落沿用原有重试策略。
    if (pending.length < items.length && error instanceof AppError &&
        /^(HTTP_\d+|NETWORK|TIMEOUT|CLASSIC_FAILED|NO_RESULT|EMPTY_REPLY|BAD_RESPONSE|RETRY_BUDGET)$/.test(error.code)) {
      error.localItems = plans.filter(plan => plan.direct != null).map(plan => ({ id: plan.id, text: plan.direct }));
    }
    throw error;
  }
  const results = new Map(response.items.map(item => [item.id, item.text]));
  const output = [];
  for (const [i, plan] of plans.entries()) {
    const value = plan.direct ?? results.get(plan.id);
    if (!value) continue;
    const text = plan.direct ?? restoreTerms(value, plan.terms);
    if (text) output.push({ id: plan.id, text: masked[i].map?.size ? restoreText(text, masked[i].map) : text });
    else response.meta.incomplete = true;
  }
  if (!output.length && response.items.length) throw new AppError('GLOSSARY_MISMATCH', '引擎未保留术语标记，请切换引擎或重试。');
  return { ...response, items: output, directCount:items.length-pending.length };
}

async function translatePrepared(items, settings, targetLang, signal, beforeSend, options = {}) {
  const logRun = debug.capture();
  const throwIfCancelled = () => checkCancelled(signal);
  const baseCheck = validateBaseUrl(settings.baseUrl, settings.provider);
  if (!baseCheck.ok) throw new AppError('BAD_BASE_URL', baseCheck.error);

  const provider = getProvider(settings.provider);
  if (!provider.classic && !settings.model) throw new AppError('BAD_MODEL','请先在设置中填写模型名称。');
  const key = options.key ?? await getKey(settings.provider, settings.baseUrl);
  if (provider.requiresKey && !key) {
    const label = provider.keyLabel || 'API Key';
    throw new AppError('MISSING_KEY', `请在设置中为此接口保存 ${label}`);
  }

  if (!(await hasOrigin(settings.baseUrl))) {
    throw new AppError(
      'NEED_ORIGIN',
      `请在设置中点「测试连接」，授权访问 ${hostFromUrl(settings.baseUrl)}`
    );
  }

  throwIfCancelled();
  // 同批可能重试或排队。每次发出前都确认实际接收方的授权与本次凭据。
  const checkAccess = async () => {
    if (!await hasOrigin(settings.baseUrl) || key !== await getKey(settings.provider,settings.baseUrl)) {
      throw new AppError('PRIVACY_CHANGED','接口权限或密钥已变化，请重新确认。');
    }
    throwIfCancelled();
  };
  // 传统翻译保留术语标记，不应用 AI 脱敏。
  if (provider.classic) {
    // 腾讯通过 URL 发送正文，必须先获得用户同意。
    if (provider.id === 'tencent' && settings.tencentUrlText !== true) {
      throw new AppError(
        'TENCENT_OPT_IN',
        '请在「隐私保护」中允许腾讯翻译把正文放进 URL，或改用 Bing、火山。'
      );
    }
    const startedAt = Date.now();
    let result;
    try {
      result = await translateClassic({
        provider,
        items,
        targetLang,
        signal,
        beforeSend: (chars, ids) => beforeSend(chars,checkAccess,ids),
        timeoutMs: settings.timeoutMs,
        allowUrlText: settings.tencentUrlText === true,
        createLogger: () => captureExchange(settings)
      });
      throwIfCancelled();
    } catch (error) {
      throwIfCancelled();
      if (error instanceof AppError) throw error;
      logRun({
        module: 'provider',
        event: 'error',
        provider: provider.id,
        model: settings.model,
        host: hostFromUrl(settings.baseUrl),
        code: 'CLASSIC_FAILED'
      });
      throw new AppError('CLASSIC_FAILED', (error && error.message) || '传统翻译请求失败');
    }
    const elapsedMs = Date.now() - startedAt;
    logRun({
      module: 'run',
      event: 'done',
      provider: provider.id,
      model: settings.model,
      host: hostFromUrl(settings.baseUrl),
      ms: elapsedMs,
      batches: result.requests,
      code: 'OK'
    });
    await bumpStats({ requests: result.requests, chars: result.chars, errors: 0 }, signal);
    throwIfCancelled();
    pushLog({
      ok: true,
      host: result.meta.host,
      provider: result.meta.provider,
      model: result.meta.model,
      chars: result.chars,
      masked: 0,
      requests: result.requests,
      ms: elapsedMs
    });
    if (!result.items.length && result.requests) throw new AppError('NO_RESULT', '未收到有效译文');
    return { ok: true, items: result.items, meta: { ...result.meta, elapsedMs }, sampleLength: result.chars };
  }

  const started = Date.now();
  const batches = chunkItems(items, settings.maxCharsPerRequest, 20);
  logRun({
    module: 'run',
    event: 'start',
    provider: provider.id,
    model: settings.model,
    host: hostFromUrl(settings.baseUrl),
    batches: batches.length
  });
  const results = [];
  let maskedTotal = 0;
  let requestCount = 0;
  let sentChars = 0;
  let skippedSegments = false;
  let lastContent = '';
  let incomplete = false;

  // 所有批次共享重试预算，限制拆分后的请求总数。
  const budget = { left: Math.max(6, batches.length * 3) };

  const splitAndRun = async (batch, depth, boost, maskedCount) => {
    const mid = Math.ceil(batch.length / 2);
    const left = await runBatch(batch.slice(0, mid), depth + 1, boost);
    const right = await runBatch(batch.slice(mid), depth + 1, boost);
    return {
      items: [...left.items, ...right.items],
      masked: maskedCount + left.masked + right.masked,
      lastContent: right.lastContent || left.lastContent,
      incomplete: !!(left.incomplete || right.incomplete)
    };
  };

  // 仅重试缺失或截断的段落。
  const runBatch = async (batch, depth = 0, boost = 1) => {
    throwIfCancelled();
    if (budget.left <= 0) {
      throw new AppError('RETRY_BUDGET', '模型连续返回不完整，已停止重试以控制请求量');
    }

    let prepared = batch.map((item) => ({ id: item.id, text: item.text, map: new Map() }));
    let maskedCount = 0;
    if (batch[0].maskedCount !== undefined) {
      // 启用术语库时，已在匹配之前脱敏。分批和重试沿用相同的标记。
      maskedCount = batch.reduce((sum, item) => sum + item.maskedCount, 0);
    } else if (settings.masking) {
      const masked = maskBatch(batch);
      maskedCount = masked.count;
      prepared = masked.items.map((item) => ({ id: item.id, text: item.text, map: item.map }));
    }

    const chars = prepared.reduce((sum, item) => sum + item.text.length, 0);
    const { messages, keys } = buildTranslateMessages({
      items: prepared.map((item) => ({ id: item.id, text: item.text })),
      targetLang, preset: options.preset, context: options.context
    });
    const maxTokens = Math.min(
      8192,
      Math.max(512, Math.round(estimateMaxTokens(chars, targetLang) * boost))
    );

    const requestStarted = Date.now();
    const sourceChars = batch.reduce((sum, item) => sum + (item.sourceChars ?? item.text.length), 0);
    const { resp, text, invalid } = await callModel({
      settings,
      key,
      messages,
      maxTokens,
      jsonMode: true,
      signal,
      beforeSend: async () => {
        const removed = await beforeSend(sourceChars,checkAccess,batch.map(item => item.id));
        if (removed?.size) return removed;
        requestCount++;
        sentChars += sourceChars;
      }
    });
    throwIfCancelled();
    if (invalid) {
      // 失效段落不进入提示词。其余段重新编号，避免译文错位。
      skippedSegments = true;
      const remaining = batch.filter(item => !invalid.has(item.id));
      return remaining.length ? runBatch(remaining, depth, boost)
        : {items:[], masked:0, lastContent:'', incomplete:false};
    }
    logRun({
      module: 'batch',
      event: 'response',
      provider: provider.id,
      model: settings.model,
      host: hostFromUrl(settings.baseUrl),
      ms: Date.now() - requestStarted,
      batches: 1,
      code: resp.ok ? 'OK' : 'HTTP_' + resp.status
    });
    budget.left -= 1;
    throwIfCancelled();
    if (!resp.ok) throw new AppError('HTTP_' + resp.status, mapHttpError(resp.status));

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new AppError('BAD_RESPONSE', '提供商返回的不是 JSON，检查接口地址是否为 OpenAI 兼容接口');
    }
    if (options.recordUsage) await options.recordUsage(data);
    const content = extractContent(data);
    const finish = data && data.choices && data.choices[0] ? data.choices[0].finish_reason : '';

    // 输出为空时，拆分批次或提高单段输出上限。
    if (!content) {
      logRun({
        module: 'batch',
        event: 'retry',
        provider: provider.id,
        model: settings.model,
        host: hostFromUrl(settings.baseUrl),
        batches: batch.length,
        code: 'EMPTY'
      });
      if (depth < 3 && budget.left > 0) {
        if (batch.length > 1) return splitAndRun(batch, depth, boost, maskedCount);
        return runBatch(batch, depth + 1, boost * 1.5);
      }
      throw new AppError('EMPTY_REPLY', '模型没有返回内容，可能被内容策略拦截或额度不足');
    }

    const parsed = parseTranslationPayload(content, keys);

    // 保留已译段落，单独收集缺失项。
    const out = [];
    const missing = [];
    prepared.forEach((item, index) => {
      const value = parsed.get(keys[index]);
      if (!value) {
        missing.push(batch[index]);
        return;
      }
      out.push({
        id: item.id,
        text: item.map.size ? restoreText(value, item.map) : value
      });
    });

    /* 输出被截断时，最后一个值可能只写了一半：只重发最后一段。 */
    if (finish === 'length' && !missing.length && batch.length && depth < 3 && budget.left > 1) {
      logRun({
        module: 'batch',
        event: 'retry',
        provider: provider.id,
        model: settings.model,
        host: hostFromUrl(settings.baseUrl),
        batches: 1,
        code: 'TRUNCATED'
      });
      try {
        const last = batch[batch.length - 1];
        const tail = await runBatch([last], depth + 1, boost * 1.5);
        const index = out.findIndex((entry) => entry.id === last.id);
        if (index >= 0 && tail.items[0]) out[index] = tail.items[0];
        return {
          items: out,
          masked: maskedCount + tail.masked,
          lastContent: tail.lastContent || content,
          incomplete: !!tail.incomplete
        };
      } catch (error) {
        if (
          error instanceof AppError &&
          error.code !== 'PAGE_BUDGET' &&
          error.code !== 'RUN_EXPIRED' &&
          error.code !== 'PRIVACY_CHANGED' &&
          error.code !== 'MASK_FAILED' &&
          error.code !== 'MASK_INCOMPLETE' &&
          error.code !== 'CANCELLED'
        ) {
          return { items: out, masked: maskedCount, lastContent: content, incomplete: true };
        }
        throw error;
      }
    }

    if (!missing.length) {
      return { items: out, masked: maskedCount, lastContent: content, incomplete: finish === 'length' };
    }

    if (depth < 3 && budget.left > 1) {
      logRun({
        module: 'batch',
        event: 'retry',
        provider: provider.id,
        model: settings.model,
        host: hostFromUrl(settings.baseUrl),
        batches: missing.length,
        code: finish === 'length' ? 'TRUNCATED' : 'MISSING'
      });
      try {
        let retried;
        if (missing.length > 1) {
          const mid = Math.ceil(missing.length / 2);
          const left = await runBatch(missing.slice(0, mid), depth + 1);
          const right = await runBatch(missing.slice(mid), depth + 1);
          retried = {
            items: [...left.items, ...right.items],
            masked: left.masked + right.masked,
            lastContent: right.lastContent || left.lastContent,
            incomplete: !!(left.incomplete || right.incomplete)
          };
        } else {
          const one = await runBatch(missing, depth + 1, finish === 'length' ? boost * 1.5 : boost);
          retried = {
            items: one.items,
            masked: one.masked,
            lastContent: one.lastContent,
            incomplete: !!one.incomplete
          };
        }
        return {
          items: [...out, ...retried.items],
          masked: maskedCount + retried.masked,
          lastContent: retried.lastContent || content,
          incomplete: !!retried.incomplete
        };
      } catch (error) {
        // 允许部分成功。取消、权限、预算和脱敏错误必须上报。
        if (
          error instanceof AppError &&
          error.code !== 'CANCELLED' &&
          error.code !== 'PAGE_BUDGET' &&
          error.code !== 'RUN_EXPIRED' &&
          error.code !== 'PRIVACY_CHANGED' &&
          error.code !== 'MASK_FAILED' &&
          error.code !== 'MASK_INCOMPLETE'
        ) {
          return { items: out, masked: maskedCount, lastContent: content, incomplete: true };
        }
        throw error;
      }
    }

    /* 已到最大递归深度仍有缺失：返回已拿到的部分，不再让整页报错。 */
    return { items: out, masked: maskedCount, lastContent: content, incomplete: true };
  };

  for (const batch of batches) {
    throwIfCancelled();
    const out = await runBatch(batch);
    results.push(...out.items);
    maskedTotal += out.masked;
    lastContent = out.lastContent || lastContent;
    if (out.incomplete) incomplete = true;
  }

  // 统计成功前再次检查取消状态。
  throwIfCancelled();

  const elapsedMs = Date.now() - started;
  const meta = {
    provider: provider.label,
    providerId: provider.id,
    model: settings.model,
    host: hostFromUrl(settings.baseUrl),
    masked: maskedTotal,
    requests: requestCount,
    elapsedMs,
    incomplete
  };

  logRun({
    module: 'run',
    event: 'done',
    provider: provider.id,
    model: settings.model,
    host: hostFromUrl(settings.baseUrl),
    ms: elapsedMs,
    batches: batches.length,
    code: incomplete ? 'PARTIAL' : 'OK'
  });
  await bumpStats({ requests: requestCount, chars: sentChars, errors: 0 }, signal);
  throwIfCancelled();
  pushLog({ ok: true, host: meta.host, provider: meta.provider, model: meta.model, chars: sentChars, masked: maskedTotal, requests: requestCount, ms: elapsedMs, partial: incomplete || undefined });

  if (!results.length && !skippedSegments) {
    throw new AppError('NO_RESULT', '未收到有效译文，请检查模型输出格式');
  }

  return { ok: true, items: results, meta, sampleLength: lastContent.length };
}

/* 单词词典 */

const DICT_BASE = 'https://api.dictionaryapi.dev/api/v2/entries/en/';

function hasPhonetic(entries) {
  return (entries || []).some((entry) => {
    if (typeof entry.phonetic === 'string' && entry.phonetic.trim()) return true;
    return (entry.phonetics || []).some((item) => item && typeof item.text === 'string' && item.text.trim());
  });
}

async function requestDictionary(candidate, signal, sender,selectionId) {
  checkCancelled(signal);
  await verifyDocument(sender,undefined,selectionId);
  if (!(await settingsForPage(sender.url)).onlineDictionary) {
    throw new AppError('DICTIONARY_DISABLED', '联网词典已关闭');
  }
  checkCancelled(signal);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 9000);
  const url = DICT_BASE + encodeURIComponent(candidate);
  const request = { method: 'GET', url };
  const logExchange = debug.capture();
  let reported = false;
  const report = (response, code) => {
    reported = true;
    logExchange({
      module: 'dictionary', event: 'exchange', provider: 'dictionaryapi',
      host: 'api.dictionaryapi.dev', code, request, response
    });
  };
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      redirect: 'error'
    });
    checkCancelled(signal);
    const raw = await res.text();
    checkCancelled(signal);
    /* 404 和非 2xx 也保留完整响应体，方便排查词典服务。 */
    report({ status: res.status, headers: res.headers, body: raw }, res.ok ? 'OK' : 'HTTP_' + res.status);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`词典接口返回 HTTP ${res.status}`);
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error('词典接口返回的不是 JSON');
    }
    return Array.isArray(data) && data.length ? data : null;
  } catch (error) {
    checkCancelled(signal);
    if (!reported) {
      const code = error && error.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK';
      report({ error: code }, code);
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
    clearTimeout(timer);
  }
}

async function dictionaryLookup(rawWord, context, signal, sender,selectionId) {
  await ensureDebugConfigured();
  const word = String(rawWord || '').trim();
  if (word.length < 2 || word.length > 64 || !/^[\p{Script=Latin}][\p{Script=Latin}'’\-]*$/u.test(word)) {
    throw new AppError('BAD_WORD', '只能查询单个英文单词');
  }

  const candidates = dictionaryCandidates(word).slice(0, 6);
  let entries = null;
  let candidate = '';
  let lastError = null;

  for (const item of candidates) {
    try {
      const result = await requestDictionary(item, signal, sender,selectionId);
      if (result) {
        entries = result;
        candidate = item;
        break;
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      lastError = error;
      break;
    }
  }

  if (!entries) {
    if (lastError) throw new AppError('DICT_NETWORK', '词典服务暂时不可用，已改用普通翻译');
    return { ok: false, code: 'NOT_FOUND', error: '没有找到这个单词的词条', debugEnabled: debug.enabled };
  }

  let phoneticEntries = [];
  if (!hasPhonetic(entries)) {
    for (const item of candidates) {
      if (item === candidate) continue;
      try {
        const result = await requestDictionary(item, signal, sender,selectionId);
        if (result && hasPhonetic(result)) {
          phoneticEntries = result;
          break;
        }
      } catch (error) {
        if (error instanceof AppError) throw error;
        /* 音标只是增强项，失败不影响主词条 */
      }
    }
  }

  const data = normalizeWordEntries(entries, phoneticEntries, word, context);
  if (!data) return { ok: false, code: 'NOT_FOUND', error: '没有找到可用的词义', debugEnabled: debug.enabled };
  return { ok: true, data, debugEnabled: debug.enabled };
}

async function saveWordFeedback(word, vote) {
  const key = 'byok.wordFeedback';
  const data = await chrome.storage.local.get(key);
  const list = Array.isArray(data[key]) ? data[key] : [];
  list.push({
    word: String(word || '').slice(0, 64),
    vote: vote === 'down' ? 'down' : 'up',
    at: Date.now()
  });
  await chrome.storage.local.set({ [key]: list.slice(-200) });
}

async function testProvider(msg, signal) {
  await ensureDebugConfigured();
  const requested = getProvider(msg.provider);
  if (!requested.local && !requested.classic) {
    // 先验证用户输入，避免 normalizeSettings 回退到其他地址后携带测试凭证。
    const raw = validateBaseUrl(msg.baseUrl, requested.id);
    if (!raw.ok) throw new AppError('BAD_BASE_URL', raw.error);
  }
  const settings = normalizeSettings({
    ...(await getSettings()),
    provider: msg.provider,
    baseUrl: msg.baseUrl,
    model: msg.model
  });
  if (getProvider(settings.provider).local) {
    throw new AppError('LOCAL_NO_TEST', '本地翻译不需要测试连接');
  }
  const check = validateBaseUrl(settings.baseUrl, settings.provider);
  if (!check.ok) throw new AppError('BAD_BASE_URL', check.error);
  if (!settings.model) throw new AppError('BAD_MODEL', '请填写模型名称');

  const provider = getProvider(settings.provider);
  const key = String(msg.key || '').trim() || (await getKey(settings.provider, settings.baseUrl));
  if (provider.requiresKey && !key) throw new AppError('MISSING_KEY', '请先填写 API Key');

  if (!(await hasOrigin(settings.baseUrl))) {
    throw new AppError(
      'NEED_ORIGIN',
      `请在设置中点「测试连接」，授权访问 ${hostFromUrl(settings.baseUrl)}`
    );
  }

  if (provider.classic) {
    const startedAt = Date.now();
    try {
      const result = await translateClassic({
        provider,
        signal,
        allowUrlText: settings.tencentUrlText === true,
        items: [{ id: 't1', text: 'Hello, this is a connection test.' }],
        createLogger: () => captureExchange(settings),
        targetLang: settings.targetLang,
        timeoutMs: settings.timeoutMs
      });
      const sample = result.items[0]?.text.trim();
      if (!sample) throw new AppError('NO_RESULT', '翻译服务未返回测试译文');
      return {
        ok: true,
        sample,
        meta: {
          provider: provider.label,
          model: '标准翻译',
          elapsedMs: Date.now() - startedAt
        }
      };
    } catch (error) {
      throw new AppError('CLASSIC_FAILED', (error && error.message) || '传统翻译连接失败');
    }
  }

  const sample = 'Hello, this is a connection test.';
  const { messages, keys } = buildTranslateMessages({
    items: [{ id: 't', text: sample }],
    targetLang: settings.targetLang
  });
  const started = Date.now();
  const { resp, text } = await callModel({
    settings,
    key,
    messages,
    maxTokens: 512,
    signal,
    jsonMode: false
  });
  if (!resp.ok) throw new AppError('HTTP_' + resp.status, mapHttpError(resp.status));

  let content = '';
  try {
    content = extractContent(JSON.parse(text));
  } catch {
    throw new AppError('BAD_RESPONSE', '返回内容不是 JSON，确认 Base URL 是 OpenAI 兼容接口');
  }
  const parsed = parseTranslationPayload(content, keys);
  const translated = parsed.get('t1');
  if (!translated) throw new AppError('NO_RESULT', '模型未按翻译协议返回有效测试译文');

  return {
    ok: true,
    sample: translated,
    meta: {
      provider: provider.label,
      model: settings.model,
      elapsedMs: Date.now() - started
    }
  };
}

/* 统计 */

let statsChain = Promise.resolve();

/* 串行化统计写入：并发批次同时读改写会互相覆盖计数 */
function bumpStats(delta, signal) {
  statsChain = statsChain
    .then(async () => {
      const current = await readLocal(STORE.stats, null);
      if (signal?.aborted || clearingData || invalidations) return null;
      const stats = current && typeof current === 'object' ? current : { requests: 0, chars: 0, errors: 0 };
      const next = {
        requests: (stats.requests || 0) + (delta.requests || 0),
        chars: (stats.chars || 0) + (delta.chars || 0),
        errors: (stats.errors || 0) + (delta.errors || 0),
        updatedAt: Date.now()
      };
      await chrome.storage.local.set({ [STORE.stats]: next });
      return next;
    })
    .catch(() => null);
  return statsChain;
}

/* 仅内存的请求日志：不落盘、不含原文，只记去向与规模。 */
const requestLog = [];
function pushLog(entry) {
  requestLog.push({ at: Date.now(), ...entry });
  if (requestLog.length > 30) requestLog.shift();
}

/* 消息 */

/* 精译只接受当前页的一段编号原文。预览和确认共用准备步骤，避免两次处理产生不同的外发内容。 */
const previews = new Map();
const PREVIEW_TTL = 5 * 60 * 1000;

function expiredPreview() {
  return new AppError('PREVIEW_EXPIRED', '段落、服务或授权已变化，请重新预览。');
}

async function paragraphRun(msg, sender, signal) {
  const run = await runTransaction(() => loadRun(sender, msg.runToken, signal));
  if (!msg.targetLang || msg.targetLang !== run.targetLang || pickerFor(sender.tab.id, sender.documentId)) {
    throw expiredPreview();
  }
  const base = await settingsForPage(sender.url);
  if (invalidatesRuns(run.settings, base)) throw expiredPreview();
  return { run, base };
}

async function paragraphEngine(base, providerId) {
  const settings = settingsForEngine(base, providerId);
  const provider = getProvider(providerId);
  const { baseUrl } = settings;
  const kind = provider.local ? 'local' : provider.classic ? 'classic' : 'ai';
  if (kind === 'ai' && !settings.model) throw expiredPreview();
  if (provider.local) return { settings, kind, receiver:'Chrome 本机翻译', key:'' };
  if (!validateBaseUrl(baseUrl, providerId).ok || !(await hasOrigin(baseUrl)) ||
      (providerId === 'tencent' && !settings.tencentUrlText)) throw expiredPreview();
  const key = await getKey(providerId, baseUrl);
  if (provider.requiresKey && !key) throw expiredPreview();
  return { settings, kind, receiver:new URL(baseUrl).origin, key };
}

async function paragraphEngines(msg, sender) {
  const {base} = await paragraphRun(msg, sender);
  const choices = await Promise.all(PROVIDERS.map(async ({id, label}) => {
    try {
      const {kind, receiver} = await paragraphEngine(base, id);
      return {id,label,kind,receiver};
    } catch {
      return null;
    }
  }));
  return {ok:true, current:base.provider, engines:choices.filter(Boolean)};
}

function paragraphInput(msg, kind) {
  const item = msg.items?.[0];
  if (msg.purpose !== 'paragraph' || !msg.selectionId || typeof msg.selectionId !== 'string' ||
      msg.selectionId.length > 100 || !Array.isArray(msg.items) || msg.items.length !== 1 ||
      item?.id !== 'selection' || typeof item.text !== 'string' || !item.text.trim() || item.text.length > 5000) {
    throw new AppError('BAD_PARAGRAPH', '请只选择一段不超过 5000 字符的原文。');
  }
  const preset = kind === 'ai' ? msg.preset ?? 'general' : undefined;
  if ((kind === 'ai' && !isPrecisionPreset(preset)) || (kind !== 'ai' && (msg.context || msg.preset))) {
    throw new AppError('BAD_PRESET','只有 AI 精译支持领域预设和邻段。');
  }
  let context;
  if (msg.context !== undefined) {
    const {before, after} = msg.context || {};
    if (typeof before !== 'string' || typeof after !== 'string' || !(before + after).trim() ||
        before.length + after.length > 600) throw expiredPreview();
    context = {before,after};
  }
  return {item:{id:'selection', text:item.text}, preset, context};
}

async function prepareParagraph(msg, sender, signal) {
  const {run,base} = await paragraphRun(msg, sender, signal);
  const {settings, kind, receiver, key} = await paragraphEngine(base, msg.provider);
  const {item, preset, context} = paragraphInput(msg, kind);
  const glossary = glossaryFor(await getGlossary(), msg.targetLang, run.origin);
  const [masked] = kind === 'ai' && settings.masking ? maskBatch([item]).items : [item];
  const [plan] = prepareTerms([masked], glossary, msg.targetLang);
  const direct = plan.direct != null;
  if (!direct && kind !== 'local' && plan.text.length > 5000) {
    throw new AppError('TOO_LARGE', '替换标记后超过 5000 字符，请缩短原文。');
  }
  let neighbors;
  if (context && !direct) {
    // 邻段始终脱敏并保护术语。只使用编号文本，词条译法不进入预览或请求。
    const safe = maskBatch(Object.entries(context).map(([id,text]) => ({id,text}))).items;
    const [before, after] = prepareTerms(safe, glossary, msg.targetLang);
    neighbors = {before:before.text,after:after.text};
    if (neighbors.before.length + neighbors.after.length > 600) {
      throw new AppError('TOO_LARGE', '替换标记后邻段超过 600 字符，请取消附带邻段。');
    }
  }
  const chars = direct || kind === 'local' ? 0 :
    plan.text.length + (neighbors ? neighbors.before.length + neighbors.after.length : 0);
  // 后台只留一次性凭证和摘要，不缓存正文、邻段或凭据。
  const binding = JSON.stringify([sender.tab.id,sender.documentId,sender.url,run.token,msg.selectionId,
    msg.targetLang,settings.provider,settings.baseUrl,settings.model,key,settings.masking,
    glossary?.revision,item.text,plan.text,preset,context,neighbors]);
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(binding));
  const digest = Array.from(new Uint8Array(bytes)).join('.');
  checkCancelled(signal);
  return {digest, kind, settings, key, plan, masked, preset, context:neighbors,
    preview:{receiver:direct ? '本机术语库' : receiver, text:plan.text, context:neighbors, chars}};
}

async function previewParagraph(msg, sender) {
  const tabId = sender.tab.id;
  return withTask(tabId,selectionToken(msg),async signal => {
    const {digest,preview} = await prepareParagraph(msg,sender,signal);
    const ticket = crypto.randomUUID();
    previews.set(tabId,{ticket,digest,selectionId:msg.selectionId,at:Date.now()});
    return {ok:true,ticket,...preview};
  });
}

function translateParagraph(msg, sender, local) {
  const tabId = sender.tab.id;
  const saved = previews.get(tabId);
  if (!saved || saved.ticket !== msg.ticket || Date.now()-saved.at > PREVIEW_TTL) throw expiredPreview();
  previews.delete(tabId);
  return withTask(tabId,selectionToken(msg),async signal => {
    const prepared = await prepareParagraph(msg,sender,signal);
    const {kind,settings,plan,masked,preset,context} = prepared;
    if (prepared.digest !== saved.digest || local !== (kind === 'local')) throw expiredPreview();
    const checkPage = async () => {
      const valid = await chrome.tabs.sendMessage(tabId,{
        type:'byok:verify-paragraph', runToken:msg.runToken, selectionId:msg.selectionId,
        text:msg.items[0].text, context:msg.context
      }, {documentId:sender.documentId}).catch(() => null);
      checkCancelled(signal);
      if (!valid?.ok) throw expiredPreview();
    };
    const verify = async () => {
      await checkPage();
      // 网页复查可能需要等待。每次实际发送前重新核对凭据、接口和词表。
      if ((await prepareParagraph(msg,sender,signal)).digest !== saved.digest) throw expiredPreview();
    };
    if (local || plan.direct != null) {
      await verify();
      return {ok:true,items:[local ? plan : {id:plan.id,text:plan.direct}]};
    }
    await ensureDebugConfigured();
    const beforeSend = async (chars,checkAccess) => {
      await verify();
      await checkAccess();
      await runTransaction(async () => {
        const run = await loadRun(sender,msg.runToken,signal);
        const precisionChars = (run.precisionChars || 0) + chars;
        await chrome.storage.session.set({[runKey(tabId)]:{...run,precisionChars}});
      });
    };
    const response = await translatePrepared([{
      id:plan.id, text:plan.text, maskedCount:masked.map?.size || 0,
      sourceChars:prepared.preview.chars
    }],settings,msg.targetLang,signal,beforeSend,{preset,context,key:prepared.key});
    await verify();
    const value = restoreTerms(response.items[0]?.text, plan.terms);
    if (!value) throw new AppError('GLOSSARY_MISMATCH','精译丢失术语标记，请更换引擎。');
    return {ok:true,items:[{id:plan.id,text:masked.map?.size ? restoreText(value,masked.map) : value}]};
  });
}


async function buildEngineList(settings) {
  if (settings.localOnly) {
    return {current:'local',classic:[],ai:[{id:'local',label:getProvider('local').label,kind:'ai',local:true,available:true}]};
  }
  const classic = PROVIDERS.filter((provider) => provider.classic).map((provider) => ({
    id: provider.id,
    label: provider.label,
    kind: 'classic',
    available: true
  }));

  const ai = [];
  for (const provider of PROVIDERS) {
    if (provider.classic) continue;
    if (provider.local) {
      ai.push({
        id: provider.id,
        label: provider.label,
        kind: 'ai',
        local: true,
        available: true
      });
      continue;
    }
    if (provider.id === 'lmstudio' && settings.provider !== 'lmstudio') continue;
    if (provider.id === 'ollama' && settings.provider !== 'ollama') continue;
    if (provider.id === 'custom' && settings.provider !== 'custom') continue;
    const baseUrl = provider.id === 'custom' || provider.id === settings.provider
      ? settings.baseUrl
      : provider.baseUrl;
    if (!baseUrl) continue;
    const status = await keyStatus(provider.id, baseUrl);
    if (status.hasKey) {
      ai.push({
        id: provider.id,
        label: provider.label,
        kind: 'ai',
        local: false,
        available: true
      });
    }
  }

  return { current: settings.provider, classic, ai };
}

/** 划词弹窗切换引擎时，只在这一次请求里覆盖 provider，不改全局设置。 */
function settingsForEngine(base, providerId) {
  if (base.localOnly && providerId !== 'local') throw new AppError('FORBIDDEN','本站只允许 Chrome 本机翻译。');
  const provider = getProvider(providerId);
  if (provider.id !== providerId) throw new AppError('BAD_ENGINE', '未知的翻译引擎');
  if (provider.id === base.provider) return base;
  // 与 buildEngineList 一致，本机服务和自定义地址只能在已配置为当前引擎时使用。
  if (['custom', 'lmstudio', 'ollama'].includes(provider.id)) {
    throw new AppError('ENGINE_UNAVAILABLE', '请先在设置中配置并选用此引擎');
  }

  if (provider.classic) {
    return normalizeSettings({
      ...base,
      provider: provider.id,
      baseUrl: provider.baseUrl,
      model: provider.defaultModel || 'standard'
    });
  }
  if (provider.local) {
    return normalizeSettings({
      ...base,
      provider: provider.id,
      baseUrl: '',
      model: provider.defaultModel || 'chrome-builtin'
    });
  }
  return normalizeSettings({
    ...base,
    provider: provider.id,
    baseUrl: provider.baseUrl,
    model: provider.defaultModel || (provider.models || [])[0] || ''
  });
}

async function buildState(msg) {
  const defaults = await getSettings();
  let settings = defaults;
  let site;
  if (msg.tabId !== undefined) {
    const tab = await regionTab(msg.tabId, msg.expectedUrl);
    const {policy,days,memoryRevision} = await readPolicy(new URL(tab.url).origin);
    site = {policy,days:tab.incognito ? 0 : days,incognito:!!tab.incognito,defaultEngine:engineInfo(defaults),
      memoryRevision:tab.incognito ? '' : memoryRevision,autoPermission:await hasOrigin(tab.url),
      engines:tab.incognito ? [] : await availableBindings(defaults)};
    try {
      settings = await effectiveSettings(defaults,policy);
    } catch (error) {
      site.error = error.message;
    }
  }
  const provider = getProvider(settings.provider);
  const keys = await keyStatus(settings.provider, settings.baseUrl);
  const rules = await getRules();
  const stats = await readLocal(STORE.stats, { requests: 0, chars: 0, errors: 0 });
  const permissionOk = provider.local ? true : await hasOrigin(settings.baseUrl);
  return {
    ok: true,
    site,
    settings,
    provider: {
      id: provider.id,
      label: provider.label,
      requiresKey: !!provider.requiresKey,
      local: !!provider.local,
      classic: !!provider.classic,
      noKey: !!provider.noKey,
      credentialMode: provider.credentialMode || 'single',
      keyLabel: provider.keyLabel || 'API Key',
      secretLabel: provider.secretLabel || '密钥',
      jsonMode: !!provider.jsonMode,
      keyUrl: provider.keyUrl || ''
    },
    keys,
    permissionOk,
    providers: PROVIDERS,
    targets: TARGET_LANGS,
    modes: MODES,
    rules,
    stats,
    log: requestLog.slice(-10)
  };
}

// 清空需要等待已经提交的存储写操作，不能让延迟返回的密钥、反馈等恢复已删数据。
// 不在这里等翻译任务（它们由 AbortController 中断），也不等待页面发回 cancel。
const STORAGE_MUTATIONS = new Set([
  'byok:set-memory', 'byok:clear-memory', 'byok:set-site-engine', 'byok:memory-write',
  'byok:pick-region', 'byok:reset-regions', 'byok:save-region',
  'byok:save-glossary', 'byok:add-term', 'byok:refresh-terms',
  'byok:save-settings', 'byok:save-key', 'byok:set-key-scope', 'byok:set-rule',
  'byok:resident-access', 'byok:word-feedback', 'byok:debug-selection', 'byok:debug-local', 'byok:debug'
]);
const pendingWrites = new Set();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const type = msg && msg.type;
  if (typeof type !== 'string') return undefined;
  if (sender.id !== EXT_ID) return undefined;

  const fromPage = String(sender.url || '').startsWith(EXT_ORIGIN);
  const fromContent = !!sender.tab && !fromPage && !sender.frameId &&
    /^https?:\/\//i.test(sender.url || '');

  const run = async () => {
    if (clearingData && STORAGE_MUTATIONS.has(type)) throw new AppError('CANCELLED', '正在清空数据，请稍候');
    switch (type) {
      case 'byok:get-state':
        if (!fromPage) throw new AppError('FORBIDDEN', '不允许的调用来源');
        return buildState(msg);

      case 'byok:set-memory':
      case 'byok:clear-memory':
      case 'byok:set-site-engine':
        if (!fromPage || sender.tab?.incognito) throw new AppError('FORBIDDEN','请从普通窗口的扩展界面操作。');
        return changeSite(msg);

      case 'byok:memory-read':
      case 'byok:memory-write':
        if (!fromContent) throw new AppError('FORBIDDEN','仅允许网页翻译使用记忆。');
        return pageMemory(msg,sender);

      case 'byok:run-usage':
        if (!fromContent) throw new AppError('FORBIDDEN','仅允许查看当前页面用量。');
        return runTransaction(async () => {
          const run = await loadRun(sender,msg.runToken,undefined,0,true);
          const tokenUsage = run.tokenUsage?.count && run.tokenUsage.count === run.remoteRequests
            ? {input:run.tokenUsage.input,output:run.tokenUsage.output} : null;
          return {ok:true,usage:{remoteChars:run.spent,remoteRequests:run.remoteRequests || 0,
            tokenUsage,precisionChars:run.precisionChars || 0,remainingChars:run.settings.pageCharBudget-run.spent}};
        });

      case 'byok:get-glossary':
        if (!fromPage) throw new AppError('FORBIDDEN', '不允许的调用来源');
        return { ok: true, glossary: await getGlossary() };

      case 'byok:save-glossary':
        if (!fromPage) throw new AppError('FORBIDDEN', '不允许的调用来源');
        return { ok: true, glossary: await saveGlossary(msg.glossary) };

      case 'byok:add-term': {
        if (!fromContent || sender.tab.incognito || !['site','global'].includes(msg.scope)) {
          throw new AppError('FORBIDDEN','请在普通网页选择术语范围。');
        }
        const entry = {source:msg.source,target:msg.target,targetLang:msg.targetLang};
        if (msg.scope === 'site') entry.origin = new URL(sender.url).origin;
        await saveGlossary(null,entry);
        return {ok:true};
      }

      case 'byok:refresh-terms':
        if (!fromContent) throw new AppError('FORBIDDEN','请从当前网页更新术语。');
        return refreshTerms(msg,sender);

      case 'byok:paragraph-engines':
      case 'byok:preview-paragraph':
        if (!fromContent) throw new AppError('FORBIDDEN','请从当前网页精译。');
        return type === 'byok:paragraph-engines' ? paragraphEngines(msg,sender) : previewParagraph(msg,sender);

      case 'byok:save-settings': {
        if (!fromPage) throw new AppError('FORBIDDEN', '不允许的调用来源');
        const { before, settings, clearFailed } = await saveSettings(msg.patch);
        if (invalidatesRuns(before, settings)) await invalidateAll();
        if (before.debug !== settings.debug) await notifyTabs({ type: 'byok:debug-enabled', enabled: settings.debug });
        if (before.translationStyle !== settings.translationStyle || before.translationScale !== settings.translationScale) {
          const { translationStyle, translationScale } = settings;
          await notifyTabs({ type: 'byok:set-style', translationStyle, translationScale });
        }
        // 同步已打开页面的入口设置。
        if (before.floatingBall !== settings.floatingBall || before.onlineDictionary !== settings.onlineDictionary) {
          void broadcastFloatingBall(settings);
        }
        if (clearFailed) throw new AppError('LOG_CLEAR_FAILED', '已停止记录，但未能清空日志，请重试。');
        return { ok: true, settings };
      }

      case 'byok:save-key':
        if (!fromPage) throw new AppError('FORBIDDEN', '不允许的调用来源');
        return {
          ok: true,
          keys: await saveKey(
            msg.provider,
            msg.baseUrl,
            msg.key,
            msg.scope === 'session' ? 'session' : 'local'
          )
        };

      case 'byok:set-key-scope':
        if (!fromPage) throw new AppError('FORBIDDEN', '不允许的调用来源');
        return {
          ok: true,
          keys: await moveKeyScope(
            msg.provider,
            msg.baseUrl,
            msg.scope === 'session' ? 'session' : 'local'
          )
        };

      case 'byok:clear-all': {
        if (!fromPage) throw new AppError('FORBIDDEN', '不允许的调用来源');
        if (clearingData) throw new AppError('CANCELLED', '正在清空数据，请稍候');
        clearingData = true;
        configureDebug(null);
        try {
          await invalidateAll();
          await Promise.allSettled(pendingWrites);
          await Promise.all([statsChain, debug.clear(), settingsChain, ruleChain]);
          await chrome.storage.local.clear();
          await chrome.storage.session.clear();
          pickerPauses.clear();
          previews.clear();
          requestLog.length = 0;
          await notifyResidentTabs(false, DEFAULT_SETTINGS);
          const scripts = await chrome.scripting.getRegisteredContentScripts();
          const ids = scripts.filter((s) => s.id.startsWith('byok-auto-')).map((s) => s.id);
          if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
          await disableResidentAccess(true);
          if (!await memoryTransaction(()=>clearMemory())) {
            throw new AppError('MEMORY_CLEAR_FAILED','其他本地数据已清除，翻译记忆删除失败，请重试。');
          }
          return { ok: true };
        } finally {
          clearingData = false;
        }
      }

      case 'byok:test':
        if (!fromPage) throw new AppError('FORBIDDEN', '不允许的调用来源');
        return withTask(sender.tab?.id || 0, 'test', signal => testProvider(msg, signal));

      case 'byok:set-rule': {
        if (!fromPage || sender.tab?.incognito) throw new AppError('FORBIDDEN', '请从普通窗口的扩展界面操作。');
        const rules = await ruleTransaction(() => setRule(msg, sender));
        return { ok: true, rules };
      }

      case 'byok:pick-region':
        if (!fromPage || !Number.isInteger(msg.tabId) || !/^https?:\/\//i.test(msg.expectedUrl)) {
          throw new AppError('FORBIDDEN', '请从扩展界面选择网页区域。');
        }
        return pickRegion(msg.tabId, msg);

      case 'byok:save-region': {
        if (!fromContent || !sameOrigin(msg.expectedUrl, sender.url)) {
          throw new AppError('FORBIDDEN', '选区页面已变化。');
        }
        const tab = await regionTab(sender.tab.id, msg.expectedUrl);
        return updateRegions(tab, msg, false, sender.documentId);
      }

      case 'byok:end-picker':
        if (!fromContent || !msg.ticket) throw new AppError('FORBIDDEN','缺少选区授权。');
        await endPicker(sender.tab.id, msg.ticket);
        return {ok:true};

      case 'byok:get-reading':
      case 'byok:reset-regions': {
        if (!fromPage || !Number.isInteger(msg.tabId)) throw new AppError('FORBIDDEN','请从扩展界面操作。');
        const tab = await regionTab(msg.tabId, msg.expectedUrl);
        if (type === 'byok:reset-regions') return updateRegions(tab, msg, true);
        const reading = await readSite(new URL(tab.url).origin);
        const termsRevision = (await readLocal(STORE.glossary, {}))?.revision || '';
        return { ok:true, include:!!reading.include, excludes:reading.exclude.length, incognito:!!tab.incognito,termsRevision };
      }

      case 'byok:toggle': {
        /* 弹窗带 tabId；常驻悬浮球由内容脚本发起，用 sender.tab 定位当前页。 */
        if (!fromPage && !fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        const tabId = fromPage ? Number(msg.tabId) : sender.tab.id;
        if (!tabId) throw new AppError('BAD_TAB', '找不到当前标签页');
        return toggleTabTranslation(tabId, msg.action, {
          scope: fromPage && ['full', 'point'].includes(msg.scope) ? msg.scope : 'main',
          expectedUrl: msg.expectedUrl,
          expectedRunToken: msg.expectedRunToken,
          expectedProvider: msg.expectedProvider,
          expectedBaseUrl: msg.expectedBaseUrl,
          mode: msg.mode,
          targetLang: msg.targetLang
        });
      }

      case 'byok:cancel': {
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        const token = typeof msg.runToken === 'string' ? msg.runToken : '';
        if (!token) throw new AppError('FORBIDDEN', '缺少翻译任务标识');
        await dropRun(sender.tab.id, token);
        debugLog({ module: 'run', event: 'cancel', code: 'CANCELLED' });
        return { ok: true };
      }

      case 'byok:ball-config': {
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        const settings = await settingsForPage(sender.url);
        return { ok: true, enabled: settings.floatingBall !== false, onlineDictionary: settings.onlineDictionary };
      }

      case 'byok:page-config': {
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        const settings = await settingsForPage(sender.url);
        const rules = await getRules();
        const host = hostFromUrl(sender.url);
        const rule = host ? rules[host] : null;
        const provider = getProvider(settings.provider);
        const isLocal = !!provider.local;
        const key = await keyStatus(settings.provider, settings.baseUrl);
        const targetLang = rule?.targetLang || settings.targetLang;
        return {
          ok: true,
          incognito: !!sender.tab.incognito,
          hasGlossary: !!glossaryFor(await getGlossary(), msg.targetLang || targetLang, new URL(sender.url).origin),
          reading: await readingForPage(sender),
          hasKey: isLocal ? true : provider.requiresKey ? key.hasKey : true,
          permissionOk: isLocal ? true : await hasOrigin(settings.baseUrl),
          settings: {
            ...settings,
            mode: (rule && rule.mode) || settings.mode,
            targetLang
          },
          providerLabel: provider.label,
          classic: !!provider.classic,
          noKey: !!provider.noKey,
          keyLabel: provider.keyLabel || 'API Key',
          auto: allowsAuto(rule, sender.url, settings) && await hasOrigin(sender.url),
          engines: await buildEngineList(settings)
        };
      }

      case 'byok:begin-run':
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        return beginRun(sender.tab.id, msg, sender);

      case 'byok:prepare-local-terms':
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        if (msg.purpose === 'paragraph') return translateParagraph(msg, sender, true);
        return prepareLocalTerms(msg, sender);

      case 'byok:translate':
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        return translate(msg, sender);

      case 'byok:translate-quick':
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        if (msg.purpose === 'paragraph') return translateParagraph(msg, sender, false);
        return translate(msg, sender, true);

      case 'byok:cancel-selection':
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        if (previews.get(sender.tab.id)?.selectionId === msg.selectionId) previews.delete(sender.tab.id);
        cancelToken(sender.tab.id, selectionToken(msg));
        return { ok: true };

      case 'byok:word-data':
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        return withTask(sender.tab.id, selectionToken(msg), signal => dictionaryLookup(msg.word, msg.context, signal, sender,msg.selectionId));

      case 'byok:word-feedback':
        if (!fromContent || sender.tab.incognito) throw new AppError('FORBIDDEN', '仅在普通窗口保存单词评价。');
        await saveWordFeedback(msg.word, msg.vote);
        return { ok: true };

      case 'byok:open-options':
        chrome.runtime.openOptionsPage();
        return { ok: true };

      case 'byok:open-feedback':
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        await chrome.tabs.create({ url: chrome.runtime.getURL('options.html#feedback') });
        return { ok: true };

      case 'byok:resident-access': {
        if (!fromPage) throw new AppError('FORBIDDEN', '不允许的调用来源');
        const enabled = msg.enabled === true;
        if (enabled) await registerResidentScripts();
        else {
          await invalidateAll();
          await disableResidentAccess();
        }
        const { settings } = await saveSettings({ residentAccess: enabled });
        await notifyResidentTabs(enabled, settings);
        return { ok: true, settings };
      }

      case 'byok:open-sidepanel':
        return { ok: await openSidePanel(sender.tab) };

      case 'byok:get-rules': {
        if (!fromPage) throw new AppError('FORBIDDEN', '不允许的调用来源');
        return { ok: true, rules: await getRules() };
      }

      case 'byok:get-debug-log': {
        if (!fromPage) throw new AppError('FORBIDDEN', '不允许的调用来源');
        await ensureDebugConfigured();
        const log = await debug.read();
        return { ok: true, enabled: debug.enabled, budget: DEBUG_BYTE_BUDGET, ...log };
      }

      case 'byok:clear-debug-log':
        if (!fromPage) throw new AppError('FORBIDDEN', '不允许的调用来源');
        await ensureDebugConfigured();
        await clearDebugLog();
        return { ok: true };

      case 'byok:debug-session':
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        await ensureDebugConfigured();
        return { ok: debug.enabled, id: debug.id };

      case 'byok:debug': {
        // 普通页面事件只接收动作名。
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        const event = String(msg.event || '').toLowerCase();
        if (!PAGE_DEBUG_EVENTS.includes(event)) return { ok: false, code: 'BAD_EVENT' };
        if (!allowPageDebug(sender.tab.id)) return { ok: true, dropped: true };
        await ensureDebugConfigured();
        debugLog({ module: 'page', event });
        return { ok: true };
      }

      case 'byok:debug-local': {
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        await ensureDebugConfigured();
        if (!debug.enabled || msg.debugSession !== debug.id) return { ok: true, enabled: false };
        const run = await readSession(runKey(sender.tab.id), null);
        if (!run?.token || run.token !== msg.runToken || run.settings?.provider !== 'local' ||
            (run.documentId && run.documentId !== sender.documentId)) return { ok: false, code: 'RUN_EXPIRED' };
        const payload = localExchange(msg, msg.result, msg.error);
        if (!payload) return { ok: false, code: 'BAD_ENTRY' };
        debugLog({
          module: 'page', event: 'exchange', provider: 'local', chars: msg.text.length,
          code: payload.response.error || 'OK', ms: msg.ms, ...payload
        }, { mirror: false, session: msg.debugSession });
        return { ok: true, enabled: true };
      }

      case 'byok:debug-selection': {
        if (!fromContent) throw new AppError('FORBIDDEN', '不允许的调用来源');
        await ensureDebugConfigured();
        const event = String(msg.event || '').toLowerCase();
        if (!debug.enabled || (event === 'exchange' && msg.debugSession !== debug.id)) {
          return { ok: true, enabled: false };
        }
        if (!SELECTION_DEBUG_EVENTS.includes(event)) return { ok: false, enabled: true, code: 'BAD_EVENT' };
        if (!allowSelectionDebug(sender.tab.id)) return { ok: true, enabled: false, dropped: true };
        const payload = event === 'exchange' && msg.provider === 'local' && msg.engine === 'local'
          ? localExchange(msg.request?.body || {}, msg.response?.body, msg.response?.error)
          : null;
        debugLog({
          module: 'selection', event, level: msg.level, mode: msg.mode, chars: msg.chars,
          engine: msg.engine, provider: msg.provider, ms: msg.ms, code: msg.code, ...payload
        }, { mirror: false, session: msg.debugSession });
        return { ok: true, enabled: true };
      }

      default:
        return undefined;
    }
  };

  const operation = run();
  if (STORAGE_MUTATIONS.has(type)) pendingWrites.add(operation);
  operation
    .then((result) => sendResponse(result === undefined ? { ok: false, code: 'UNKNOWN', error: '未知请求' } : result))
    .catch((error) => {
      if (error instanceof AppError) {
        // 取消、过期或未授权的旧任务不得在清除后重新生成统计或日志。
        if (!clearingData && !['CANCELLED', 'RUN_EXPIRED', 'PRIVACY_CHANGED', 'FORBIDDEN'].includes(error.code)) {
          pushLog({ ok: false, code: error.code, ms: 0 });
          if (type === 'byok:translate') void bumpStats({ errors: 1 });
        }
        const response = { ok: false, code: error.code, error: redact(error.message) };
        if (type === 'byok:translate' && error.localItems) {
          response.items = error.localItems;
          response.directCount = error.localItems.length;
        }
        sendResponse(response);
      } else {
        if (!clearingData && type === 'byok:translate') void bumpStats({ errors: 1 });
        sendResponse({ ok: false, code: 'INTERNAL', error: redact(error && error.message) });
      }
    })
    .finally(() => pendingWrites.delete(operation));

  return true;
});

/* 生命周期 */

async function openSidePanel(tab) {
  if (!chrome.sidePanel) return false;
  try {
    if (tab && tab.id) {
      await chrome.sidePanel.open({ tabId: tab.id });
      return true;
    }
    const win = await chrome.windows.getCurrent();
    if (win && win.id) {
      await chrome.sidePanel.open({ windowId: win.id });
      return true;
    }
  } catch {
    /* 无用户手势或标签页已关闭时，交给用户从弹窗重试 */
  }
  return false;
}

async function setupContextMenus() {
  try {
    await chrome.contextMenus.removeAll();
  } catch {
    /* 没有旧菜单 */
  }
  const contexts = ['page', 'selection', 'action'];
  const create = (props) => {
    try {
      chrome.contextMenus.create({ contexts, ...props });
    } catch {
      /* 重复创建或上下文不支持时忽略 */
    }
  };
  create({ id: 'byok-menu', title: 'BYOK翻译', contexts: [...contexts, 'link'] });
  create({ id: 'byok-translate-page', parentId: 'byok-menu', title: '翻译正文', contexts: ['page', 'selection'] });
  for (const [id, title] of [['byok-pick-paragraph','翻译这一段'], ['byok-precision','精译这一段'], ['byok-pick-region','选区域翻译或跳过'], ['byok-retry-paragraph','重试这段失败的翻译']]) {
    create({ id, parentId: 'byok-menu', title, contexts: ['page', 'selection', 'link'] });
  }
  create({ id: 'byok-toggle-mode', parentId: 'byok-menu', title: '切换对照 / 仅译文（需先翻译）', contexts: ['page', 'selection'] });
  create({ id: 'byok-restore-page', parentId: 'byok-menu', title: '还原原文', contexts: ['page', 'selection'] });
  create({ id: 'byok-sep-context', parentId: 'byok-menu', type: 'separator', contexts: ['page', 'selection'] });
  create({ id: 'byok-open-sidepanel', parentId: 'byok-menu', title: '打开侧边栏' });
  create({ id: 'byok-open-options', parentId: 'byok-menu', title: '设置' });
}

async function bootstrap() {
  try {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  } catch {
    // 存储隔离设置失败时，消息接口仍不会返回密钥。
  }

  // 未保存时直接使用默认值。安装回调可能晚于用户的首次保存，不能在这里回写。
  const settings = await getSettings();
  await ensureDebugConfigured();

  if (settings?.residentAccess && await chrome.permissions.contains({ origins: ALL_SITES })) {
    await registerResidentScripts();
  } else {
    await unregisterResidentScripts();
    if (settings?.residentAccess) await saveSettings({ residentAccess: false });
  }
  await ruleTransaction(syncAllAutoScripts);

  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  } catch {
    /* 不支持 sidePanel 的旧版 Chrome 忽略 */
  }

  await setupContextMenus();
}

chrome.runtime.onInstalled.addListener(() => {
  bootstrap();
});

chrome.runtime.onStartup.addListener(() => {
  bootstrap();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const id = String(info.menuItemId || '');
  if (id === 'byok-open-options') {
    chrome.runtime.openOptionsPage();
    return;
  }
  if (id === 'byok-open-sidepanel') {
    await openSidePanel(tab);
    return;
  }
  if (!tab || !tab.id) return;
  try {
    if (id === 'byok-translate-page') await startTabTranslation(tab.id);
    else if (id === 'byok-pick-region' || id === 'byok-pick-paragraph') {
      if (info.frameId) return;
      await pickRegion(tab.id, { expectedUrl: info.pageUrl || tab.url, paragraph: id === 'byok-pick-paragraph', context: true });
    } else if (id === 'byok-precision' && !info.frameId) {
      await chrome.tabs.sendMessage(tab.id, {type:'byok:open-paragraph', expectedUrl:info.pageUrl || tab.url});
    } else if (id === 'byok-retry-paragraph' && !info.frameId) {
      await chrome.tabs.sendMessage(tab.id, { type:'byok:retry-failed', context:true, expectedUrl:info.pageUrl || tab.url });
    }
    else if (id === 'byok-toggle-mode') await toggleTabMode(tab.id);
    else if (id === 'byok-restore-page') await stopTabTranslation(tab.id);
  } catch {
    /* 受限页面静默失败，用户可以从弹窗或侧边栏看到提示 */
  }
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'toggle-translate' && command !== 'toggle-mode') return;
  try {
    if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) return;
    if (command === 'toggle-mode') return toggleTabMode(tab.id);
    const probe = await probeTab(tab.id);
    await toggleTabTranslation(tab.id, probe && probe.active ? 'stop' : 'start');
  } catch {
    if (command === 'toggle-mode') return;
    try {
      await chrome.action.openPopup();
    } catch {
      /* 快捷键在无站点授权时无法注入，交给用户点击图标 */
    }
  }
});
