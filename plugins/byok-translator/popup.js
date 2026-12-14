/* 扩展弹窗和侧边栏共用。 */

import { allowsAuto, createSiteRule, TRANSLATION_SCALES, TRANSLATION_STYLES } from './lib/settings.js';

const $ = (sel) => document.querySelector(sel);

const ui = {
  host: $('#siteHost'),
  note: $('#siteNote'),
  accessNote: $('#accessNote'),
  grant: $('#grantAccess'),
  translate: $('#translateBtn'),
  restore: $('#restoreBtn'),
  pick: $('#pickRegion'),
  reset: $('#resetRegions'),
  reading: $('#readingInfo'),
  retry: $('#retryFailed'),
  refreshTerms: $('#refreshTerms'),
  scopeGroup: $('#scopeGroup'),
  status: $('#statusLine'),
  auto: $('#autoToggle'),
  modeGroup: $('#modeGroup'),
  modeNote: $('#modeNote'),
  style: $('#translationStyle'),
  scale: $('#translationScale'),
  target: $('#targetLang'),
  providerName: $('#providerName'),
  providerModel: $('#providerModel'),
  keyLine: $('#keyLine'),
  site: $('#siteSettings'),
  siteSummary: $('#siteSummary'),
  siteOrigin: $('#siteOrigin'),
  siteResult: $('#siteResult'),
  engine: $('#siteEngine'),
  receiver: $('#siteReceiver'),
  saveEngine: $('#saveEngine'),
  memory: $('#memoryDays'),
  custom: $('#memoryCustom'),
  saveMemory: $('#saveMemory'),
  usage: $('#pageUsage'),
  usageNote: $('#usageNote'),
  counters: $('#pageCounters'),
  pageCost: $('#pageCost'),
  estimate: $('#estimate'),
  usageModel: $('#usageModel'),
  inputPrice: $('#inputPrice'),
  outputPrice: $('#outputPrice'),
  stats: $('#statsLine'),
  options: $('#optionsBtn'),
  privacy: $('#privacyLink'),
  sidePanel: $('#sidePanelBtn')
};

const isSidePanel = () => document.body.classList.contains('byok-sidepanel');
const scopeLabels = { main: '正文', full: '全页', point: '按段' };

let app = null;
let tab = null;
let pageStats = null;
let reading = null;
let pendingScope = null;
let pendingTarget = '';
let pointMode = null;
let modeShortcut = '';
let busy = false;
let refreshId = 0;
let pollTimer = 0;
let flashTimer = 0;
let flashUntil = 0;
let pollBusy = false;
let latestTotals = null;
let stateRevision = 0;
let shownRevision = -1;
let displayedEngine = '';
let displayedMemory = '';
let draftEngine = null;
let accessRetry = null;
let priceKey = '';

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

function sendTab(tabId, payload) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, payload, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, code: 'NO_CONTENT', error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, code: 'EMPTY', error: '页面没有响应' });
    });
  });
}

function flash(text, kind) {
  clearTimeout(flashTimer);
  flashUntil = Date.now() + 4200;
  ui.status.textContent = text;
  ui.status.className = 'status-line' + (kind === 'err' ? ' err' : kind === 'ok' ? ' ok' : '');
  flashTimer = setTimeout(paint, 4200);
}

function tabUrl() {
  return tab?.url || '';
}

function isWebPage() {
  if (!Number.isInteger(tab?.id) || !/^https?:\/\//i.test(tabUrl()) || !URL.canParse(tab.url)) return false;
  const {hostname, pathname} = new URL(tab.url);
  return hostname !== 'chromewebstore.google.com' && !(hostname === 'chrome.google.com' && pathname.startsWith('/webstore'));
}

function currentHost() {
  return isWebPage() ? new URL(tab.url).hostname : '';
}

async function requestAccess(pageUrl) {
  const url = new URL(pageUrl);
  const origin = `${url.protocol}//${url.hostname}/*`;
  try {
    return await chrome.permissions.request({ origins: [origin] });
  } catch {
    return false;
  }
}

function activeScope() {
  if (!pageStats?.active) return null;
  return pageStats.scope || 'main';
}

function selectedScope() {
  return pendingScope || activeScope() || 'main';
}

function selectedMode() {
  if (pendingScope === 'point') return pointMode || 'bilingual';
  if (pendingScope && activeScope() === 'point') return app.settings.mode;
  return pageStats?.active ? pageStats.mode : app.settings.mode;
}

function paintGroup(group, field, value, disabled) {
  for (const button of group.querySelectorAll('button')) {
    const on = button.dataset[field] === value;
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', String(on));
    button.disabled = disabled;
  }
}

function memoryDays() {
  return ui.memory.value === 'custom' ? ui.custom.valueAsNumber : Number(ui.memory.value);
}

function siteReadOnly() {
  return busy || !app?.site || !!app.site.incognito || !!tab?.incognito;
}

function paintMemory() {
  ui.custom.hidden = ui.memory.value !== 'custom';
  ui.memory.disabled = ui.custom.disabled = siteReadOnly();
  ui.saveMemory.textContent = ui.memory.value === '0' ? '清除记忆' : '保存期限';
  ui.saveMemory.disabled = ui.memory.disabled || (!ui.custom.hidden && !ui.custom.validity.valid) ||
    (memoryDays() > 0 && memoryDays() === app.site.days);
}

function savedEngine(site) {
  if (site.error) return '';
  const {mode, provider, baseUrl, model} = site.policy;
  if (mode !== 'bound') return mode;
  // 默认模型可能已变化。给旧绑定单独保留一项，避免误显示新模型。
  const matches = site.engines.some(e => e.id === provider && e.baseUrl === baseUrl && e.model === model);
  return matches ? provider : 'current';
}

function selectedEngine() {
  const {engines, defaultEngine, policy} = app.site;
  if (ui.engine.value === 'current') return {...policy, id:policy.provider, label:app.provider.label};
  return ui.engine.value === 'inherit' ? defaultEngine : engines.find(item => item.id === ui.engine.value);
}

function receiverName(engine) {
  return [engine.label, engine.baseUrl, engine.model].filter(Boolean).join(' · ');
}

function paintEngine() {
  const site = app.site;
  const engine = selectedEngine();
  ui.engine.disabled = siteReadOnly();
  ui.saveEngine.disabled = ui.engine.disabled || (!engine && ui.engine.value !== 'local') || ui.engine.value === savedEngine(site);
  const receiver = ui.engine.value === 'local'
    ? '仅使用 Chrome 内置翻译。禁止联网精译和联网查词。'
    : engine ? (engine.id === 'local' ? '默认使用 Chrome 内置翻译。' : '接收方 · ' + receiverName(engine))
      : site.error || '请先到设置中授权引擎。';
  const current = site.error ? '当前引擎不可用' : '当前使用 ' + (app.provider.local ? app.provider.label :
    receiverName({label:app.provider.label, baseUrl:app.settings.baseUrl, model:app.settings.model}));
  ui.receiver.textContent = draftEngine === null ? receiver :
    current + (draftEngine ? '。应用后' + receiver : '。所选引擎不可用，请重新选择。');
  ui.receiver.classList.toggle('warn', draftEngine !== null);
}

function paintSite() {
  const site = app.site;
  ui.site.hidden = !site || !isWebPage();
  if (ui.site.hidden) return;
  // 引擎和记忆分别保存，刷新一项时保留另一项的编辑内容。
  const incognito = site.incognito || tab.incognito;
  const days = incognito ? 0 : site.days;
  const engineKey = JSON.stringify([site.policy, site.engines, site.defaultEngine, site.error, incognito]);
  const memoryKey = JSON.stringify([days, site.memoryRevision, incognito]);
  if (engineKey !== displayedEngine || memoryKey !== displayedMemory) {
    ui.siteOrigin.textContent = new URL(tab.url).origin;
    ui.siteResult.classList.remove('err');
    ui.siteResult.textContent = incognito ? '隐身窗口不读写记忆。请到普通窗口更改本站设置。' : '';
  }
  if (engineKey !== displayedEngine) {
    displayedEngine = engineKey;
    const saved = savedEngine(site);
    if (incognito || draftEngine === saved) draftEngine = null;
    const choices = [new Option('沿用默认','inherit'), new Option('仅 Chrome 本机','local')];
    for (const engine of site.engines) choices.push(new Option('绑定 ' + engine.label, engine.id));
    if (draftEngine !== null && !choices.some(item => item.value === draftEngine)) draftEngine = '';
    if (site.error || draftEngine === '') {
      const invalid = new Option('请重新选择','');
      invalid.disabled = true;
      choices.unshift(invalid);
    }
    if (saved === 'current') {
      choices.push(new Option('当前 · ' + app.provider.label, 'current'));
    }
    ui.engine.replaceChildren(...choices);
    ui.engine.value = draftEngine ?? saved;
  }
  if (memoryKey !== displayedMemory) {
    displayedMemory = memoryKey;
    const standard = [0,7,30].includes(days);
    ui.memory.value = standard ? String(days) : 'custom';
    ui.custom.value = standard ? '' : String(days);
  }
  const mode = draftEngine !== null ? '引擎待应用' : site.error ? '待确认' : {inherit:'默认',local:'仅本机',bound:'已绑定'}[site.policy.mode];
  ui.siteSummary.textContent = mode + ' · ' + (incognito ? '隐身窗口只读' : days ? '记忆 ' + days + ' 天' : '记忆关闭');
  paintEngine();
  paintMemory();
}

function resetPrices() {
  priceKey = '';
  ui.inputPrice.value = ui.outputPrice.value = '';
  ui.estimate.open = false;
  ui.estimate.hidden = true;
  ui.pageCost.textContent = '费用未知';
}

function usageTokens() {
  const tokens = pageStats?.tokenUsage;
  return tokens && [tokens.input, tokens.output].every(n => Number.isSafeInteger(n) && n >= 0) ? tokens : null;
}

function paintCost() {
  const input = ui.inputPrice.valueAsNumber;
  const output = ui.outputPrice.valueAsNumber;
  const tokens = usageTokens();
  if (!priceKey || !tokens || !(input >= 0 && output >= 0)) {
    ui.pageCost.textContent = !tokens && !ui.estimate.hidden && pageStats?.pending ? '等待用量' : '费用未知';
    return;
  }
  const amount = (tokens.input * input + tokens.output * output) / 1e6;
  if (!Number.isFinite(amount)) {
    ui.pageCost.textContent = '费用未知';
    return;
  }
  const value = amount > 0 && amount < 0.000001 ? '< 0.000001' :
    amount.toLocaleString('zh-CN', {minimumFractionDigits:2, maximumFractionDigits:6});
  ui.pageCost.textContent = '网页估算 ' + value + ' 元';
}

ui.inputPrice.addEventListener('input', paintCost);
ui.outputPrice.addEventListener('input', paintCost);

function paintUsage() {
  ui.usage.hidden = !isWebPage();
  const stats = pageStats?.active ? pageStats : null;
  ui.counters.hidden = !stats;
  ui.usageNote.textContent = stats
    ? '本轮网页用量含重试。精译单列，不占网页预算。划词不计入。'
    : '每轮网页外发上限 ' + app.settings.pageCharBudget.toLocaleString('zh-CN') + ' 字符，翻译开始后显示用量。';
  if (stats) {
    for (const field of ui.counters.querySelectorAll('dd')) {
      const count = stats[field.id];
      const unit = field.id === 'remoteRequests' ? '次' : field.id.endsWith('Chars') ? '字符' : '段';
      field.textContent = Number.isSafeInteger(count) ? count.toLocaleString('zh-CN') + ' ' + unit : '—';
    }
  }
  if (!stats?.runToken || !stats.model || !stats.baseUrl) {
    resetPrices();
    return;
  }
  const key = JSON.stringify([stats.runToken,stats.providerId,stats.baseUrl,stats.model]);
  if (priceKey !== key) {
    resetPrices();
    priceKey = key;
  }
  const tokens = usageTokens();
  if (tokens) ui.estimate.hidden = false;
  ui.usageModel.textContent = stats.model + ' · ' + stats.baseUrl +
    (tokens ? '\n输入 ' + tokens.input + '，输出 ' + tokens.output + ' token。' : '');
  paintCost();
}

function paintControls() {
  paintSite();
  const current = activeScope();
  const scope = selectedScope();
  const mode = selectedMode();
  const switching = current && scope !== current;
  const stopping = current === scope;
  const unavailable = !isWebPage() || busy;
  const pending = draftEngine !== null;
  const blocked = !!app.site?.error || pending;
  const external = scope === 'full' && !app.provider.local;
  const hints = {
    main: '滚动时翻译附近的正文。',
    full: external ? '含导航和侧栏，可能发送更多文本。' : '同时翻译导航和侧栏。',
    point: '按住 Shift 指向段落，只翻译这一段。'
  };
  ui.host.textContent = currentHost() || '当前页面';
  ui.host.title = ui.host.textContent;
  ui.note.textContent = !isWebPage() ? '请在普通网页点扩展图标。'
    : pending ? '请先在「本站设置」应用引擎，或选回原引擎。' : hints[scope];
  ui.note.classList.toggle('warn', (pending || external) && isWebPage());
  paintGroup(ui.scopeGroup, 'scope', scope, unavailable);
  paintGroup(ui.modeGroup, 'mode', mode, busy);
  let modeNote = '';
  if (mode === 'hover') modeNote = '先翻译，悬停时再显示译文。';
  else if (current && !switching && modeShortcut) modeNote = `按 ${modeShortcut} 在本页切换对照和仅译文。`;
  ui.modeNote.hidden = !modeNote;
  if (ui.modeNote.textContent !== modeNote) ui.modeNote.textContent = modeNote;
  const settings = app.settings;
  const displayed = current ? pageStats : settings;
  ui.target.value = pendingTarget || displayed.targetLang;
  ui.style.value = displayed.translationStyle ?? settings.translationStyle;
  ui.scale.value = displayed.translationScale ?? settings.translationScale;
  ui.style.disabled = ui.scale.disabled = busy;
  ui.target.disabled = busy || blocked;

  ui.translate.textContent = stopping ? '还原原文'
    : switching ? '切换到' + scopeLabels[scope]
      : scope === 'point' ? '启用按段' : '翻译' + scopeLabels[scope];
  ui.translate.classList.toggle('stop', stopping);
  ui.translate.disabled = unavailable || (blocked && !stopping);
  ui.restore.hidden = !switching;
  ui.restore.disabled = unavailable;
  ui.pick.disabled = unavailable || blocked;
  if (ui.grant) {
    // 只重试用户仍在查看的选项，切换站点、引擎或范围后作废。
    const picking = accessRetry?.type === 'byok:pick-region';
    if (accessRetry && (blocked || app.site?.autoPermission ||
        accessRetry.expectedProvider !== settings.provider || accessRetry.expectedBaseUrl !== settings.baseUrl ||
        accessRetry.mode !== mode || accessRetry.targetLang !== ui.target.value ||
        (!picking && (stopping || accessRetry.scope !== scope)))) accessRetry = null;
    ui.accessNote.hidden = !accessRetry;
    ui.grant.disabled = !accessRetry || unavailable;
    ui.grant.textContent = picking ? '授权并选区域' : '授权并重试';
  }
  const info = [];
  if (reading?.include) info.push('本站正文已限定');
  if (reading?.excludes) info.push('已排除 ' + reading.excludes + ' 个区域');
  if (reading?.invalid) info.push('本站区域规则无效');
  ui.reading.textContent = info.join(' · ');
  ui.reading.parentElement.hidden = !info.length;
  ui.reset.hidden = !!tab?.incognito;
  ui.reset.disabled = unavailable;
  ui.retry.hidden = !pageStats?.active || !pageStats.retryable || !!switching;
  ui.retry.disabled = unavailable || blocked;
  ui.refreshTerms.parentElement.hidden = !pageStats?.active || !!switching ||
    typeof pageStats.termsRevision !== 'string' || typeof reading?.termsRevision !== 'string' ||
    pageStats.termsRevision === reading.termsRevision;
  ui.refreshTerms.disabled = unavailable || blocked;

  const rule = app.rules?.[currentHost()];
  ui.auto.checked = !app.site?.error && app.site?.autoPermission !== false && allowsAuto(rule, tabUrl(), settings);
  ui.auto.closest('.switch-row').querySelector('span').textContent = tab?.incognito || app.site?.incognito
    ? '自动翻译设置（隐身窗口只读）'
    : rule?.auto && !ui.auto.checked ? '原规则已暂停，改用当前引擎自动翻译正文' : '以后自动翻译此站正文';
  ui.auto.disabled = unavailable || blocked || siteReadOnly();
  ui.auto.closest('.switch-row').classList.toggle('disabled', ui.auto.disabled);
}

function paint() {
  if (!app) return;
  const s = app.settings;
  paintControls();
  paintUsage();

  ui.providerName.textContent = app.provider.label;
  const keyLabel = app.provider.keyLabel || 'API Key';
  let endpointHost = '';
  try {
    endpointHost = new URL(s.baseUrl).host;
  } catch {
    endpointHost = '';
  }

  if (app.provider.local) {
    ui.providerModel.textContent = 'Chrome 内置';
  } else if (app.provider.classic) {
    ui.providerModel.textContent = app.provider.noKey
      ? '传统翻译 · 无需密钥'
      : `传统翻译${endpointHost ? ' · ' + endpointHost : ''}`;
  } else {
    ui.providerModel.textContent = `${s.model}${endpointHost ? ' · ' + endpointHost : ''}`;
  }

  if (app.provider.local) {
    ui.keyLine.textContent = '本机翻译，无需密钥';
    ui.keyLine.className = 'key-line ok';
  } else if (app.provider.noKey) {
    ui.keyLine.textContent = `原文将发给 ${app.provider.label.replace('（免 Key）', '')}`;
    ui.keyLine.className = 'key-line ok';
  } else if (!app.provider.requiresKey) {
    ui.keyLine.textContent = '本机模型无需密钥';
    ui.keyLine.className = 'key-line';
  } else if (app.keys.hasKey) {
    const prefix = app.provider.credentialMode === 'pair' ? '' : `${keyLabel} `;
    ui.keyLine.textContent = `${prefix}${app.keys.keyHint} · ${app.keys.scope === 'session' ? '仅本次会话' : '本机保存'}`;
    ui.keyLine.className = 'key-line';
  } else {
    ui.keyLine.textContent = `原文将发给 ${endpointHost || app.provider.label}`;
    ui.keyLine.className = 'key-line warn';
  }

  const active = !!(pageStats && pageStats.active);
  if (active) {
    const current = app.providers.find(p => p.id === pageStats.providerId);
    const currentHost = pageStats.baseUrl ? new URL(pageStats.baseUrl).host : '';
    ui.providerName.textContent = '本页 · ' + (current?.label || pageStats.provider || '未知引擎');
    ui.providerModel.textContent = [pageStats.model, currentHost].filter(Boolean).join(' · ');
    ui.keyLine.textContent = current?.local
      ? '本页使用 Chrome 内置翻译'
      : currentHost ? '原文将发给 ' + currentHost : '请核对本页翻译引擎';
    if (pageStats.providerId !== s.provider || pageStats.baseUrl !== s.baseUrl) {
      ui.keyLine.textContent += '。下次使用 ' + (endpointHost || app.provider.label);
    }
    ui.keyLine.className = 'key-line' + (current?.local ? ' ok' : ' warn');
  }

  if (app.site?.error) {
    ui.providerName.textContent = '本站引擎不可用';
    ui.providerModel.textContent = app.site.policy.baseUrl || '';
    ui.keyLine.textContent = app.site.incognito ? '请到普通窗口的「本站设置」重新选择。' : '请在「本站设置」重新选择。';
    ui.keyLine.className = 'key-line warn';
    ui.status.textContent = app.site.error;
    ui.status.className = 'status-line err';
  } else if (Date.now() < flashUntil) {
    // 轮询时保留临时提示。
  } else if (active && pageStats) {
    const pending = pageStats.pending || 0;
    const empty = activeScope() === 'main' && !pending && !pageStats.done && !pageStats.rendered &&
      !pageStats.skipped && !pageStats.failed && !pageStats.lastError;
    let progress = pageStats.regionMissing ? '区域已变化，请重新选取。'
      : pageStats.region && empty ? '所选区域没有可翻译的文字。'
      : empty ? '附近未找到正文，可选区域或试试「全页」。'
      : `${pageStats.region ? '选定区域' : scopeLabels[activeScope()]} · 已翻译 ${pageStats.rendered} 段`;
    if (pending) progress += ` · 待处理 ${pending} 段`;
    if (pageStats.skipped > 0) progress += `\n已跳过 ${pageStats.skipped} 段（已是目标语言）`;
    if (pageStats.failed > 0) progress += `\n${pageStats.failed} 段翻译失败，保留原文`;
    if (ui.status.textContent !== progress) ui.status.textContent = progress;
    ui.status.className = empty ? 'status-line' : pageStats.failed > 0 ? 'status-line err' : 'status-line ok';
  } else if (!app.provider.requiresKey) {
    ui.status.textContent = app.provider.local
      ? '已就绪 · 本机翻译'
      : `就绪 · ${app.provider.label}`;
    ui.status.className = app.provider.local ? 'status-line ok' : 'status-line';
  } else if (!app.keys.hasKey) {
    ui.status.textContent = `请到“设置 → 翻译引擎”保存 ${keyLabel}`;
    ui.status.className = 'status-line err';
  } else if (!app.permissionOk) {
    ui.status.textContent = `未获 ${s.baseUrl.replace(/^https?:\/\//, '')} 访问权限。请在设置中点“测试连接”并授权。`;
    ui.status.className = 'status-line err';
  } else if (app.provider.classic) {
    ui.status.textContent = `就绪 · ${app.provider.label} · 传统翻译`;
    ui.status.className = 'status-line';
  } else {
    ui.status.textContent = `就绪 · ${app.provider.label} · ${s.model}`;
    ui.status.className = 'status-line';
  }

  paintTotals(latestTotals ?? app.stats ?? {});
}

function paintTotals(stats) {
  const chars = stats.chars || 0;
  const charsLabel = chars >= 1000 ? `${Math.round(chars / 1000)}k 字符` : `${chars} 字符`;
  ui.stats.textContent = `已完成批次累计 ${stats.requests || 0} 次请求 · ${charsLabel}`;
}

// 换页后旧权限请求、旧统计和待选范围都不能影响新页面。
function resetPage(next) {
  tab = next;
  app = null;
  displayedEngine = displayedMemory = '';
  draftEngine = null;
  accessRetry = null;
  resetPrices();
  ui.usage.hidden = true;
  ui.site.hidden = true;
  if (ui.accessNote) ui.accessNote.hidden = true;
  ui.siteResult.textContent = ui.custom.value = '';
  ui.memory.value = '0';
  ui.auto.checked = false;
  ui.providerName.textContent = ui.host.textContent = '正在读取…';
  ui.providerModel.textContent = ui.keyLine.textContent = ui.status.textContent = '';
  for (const field of document.querySelectorAll('.action-card button, .card select, #autoToggle')) field.disabled = true;
  pageStats = null;
  reading = null;
  pendingScope = null;
  pendingTarget = '';
  pointMode = null;
  busy = false;
  flashUntil = 0;
  clearTimeout(flashTimer);
}

async function refreshPage() {
  const id = ++refreshId;
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (id !== refreshId) return;
  if (tab?.id !== current?.id || tab?.url !== current?.url) {
    resetPage(current || null);
  }
  // 同一标签页刷新期间，点击事件只能使用界面已展示的接收方。
  const revision = stateRevision;
  let nextApp = app;
  let nextReading = reading;
  if (revision !== shownRevision || !app) {
    const result = await send({type:'byok:get-state', ...(isWebPage() ? {tabId:tab.id,expectedUrl:tab.url} : {})});
    if (id !== refreshId) return;
    if (!result.ok) {
      resetPage(tab);
      ui.status.textContent = result.error || '读取设置失败';
      ui.status.className = 'status-line err';
      return;
    }
    nextApp = result;
  }
  if (isWebPage() && !reading) {
    const result = await send({type:'byok:get-reading', tabId:tab.id, expectedUrl:tab.url});
    if (id !== refreshId) return;
    nextReading = result.ok ? result : {invalid: result.code === 'INTERNAL'};
  }
  const res = isWebPage() ? await sendTab(tab.id, { type: 'byok:get-stats' }) : null;
  if (id !== refreshId) return;
  app = nextApp;
  reading = nextReading;
  shownRevision = revision;
  if (!ui.target.options.length) {
    for (const lang of app.targets) ui.target.add(new Option(lang.label, lang.code));
  }
  const previous = activeScope();
  pageStats = res?.ok ? res.stats : null;
  if (previous !== activeScope()) {
    pendingScope = null;
    pendingTarget = '';
    pointMode = null;
  }
  paint();
}

async function updateSite(page, change, success) {
  const res = await send({...change,tabId:page.id,expectedUrl:page.url});
  if (page !== tab) return;
  stateRevision++;
  await refreshPage();
  if (page !== tab || !app) return;
  ui.siteResult.textContent = res.ok ? success : res.error || '保存失败，请重试。';
  ui.siteResult.classList.toggle('err', !res.ok);
}

function editMemory() {
  ui.siteResult.textContent = '';
  paintMemory();
}
ui.memory.addEventListener('change', editMemory);
ui.custom.addEventListener('input', editMemory);
ui.saveMemory.addEventListener('click', () => {
  const expectedRevision = app.site.memoryRevision;
  const days = memoryDays();
  if (days === 0 || app.site.days) {
    const action = days ? '改为保留 ' + days + ' 天' : '关闭记忆';
    if (!confirm('为 ' + ui.siteOrigin.textContent + ' ' + action + '，并立即清除本站旧记忆？')) return;
  }
  perform(page => days
    ? updateSite(page, {type:'byok:set-memory',days,expectedRevision}, '记忆已设为 ' + days + ' 天，下次翻译时生效。')
    : updateSite(page, {type:'byok:clear-memory',expectedRevision}, '已清除本站记忆并关闭保存。'));
});

ui.engine.addEventListener('change', () => {
  draftEngine = ui.engine.value === savedEngine(app.site) ? null : ui.engine.value;
  ui.siteResult.textContent = '';
  paintControls();
});
ui.saveEngine.addEventListener('click', () => {
  const value = ui.engine.value;
  const engine = selectedEngine();
  const mode = ['inherit','local'].includes(value) ? value : 'bound';
  const change = {type:'byok:set-site-engine', mode};
  if (mode !== 'local') {
    change.provider = engine.id;
    change.baseUrl = engine.baseUrl;
    change.model = engine.model;
  }
  if (engine && engine.id !== 'local') {
    const warning = app.providers.find(p => p.id === engine.id)?.classic ? '传统翻译不脱敏。' : '';
    if (!confirm('允许将 ' + ui.siteOrigin.textContent + ' 的待译文本发送给 ' + receiverName(engine) +
        '？' + warning + '更改后将还原本站页面。自动翻译仅在已有匹配授权时生效。')) {
      ui.engine.value = savedEngine(app.site);
      draftEngine = null;
      paintControls();
      return;
    }
  }
  perform(page => updateSite(page, change, '本站引擎已更新，请重新开始翻译。'));
});

async function perform(action) {
  if (busy || !tab || !app) return;
  const page = tab;
  busy = true;
  ++refreshId;
  paintControls();
  try {
    await action(page);
  } catch (error) {
    if (page === tab) flash(error.message || '操作失败，请重试', 'err');
  } finally {
    if (page === tab) {
      busy = false;
      paint();
    }
  }
}

function startRequest(scope, mode, targetLang) {
  return {
    type: 'byok:toggle', tabId: tab.id, action: 'start', scope, mode, targetLang,
    expectedUrl: tab.url,
    expectedProvider: app.settings.provider,
    expectedBaseUrl: app.settings.baseUrl
  };
}

async function runPageAction(page, message, patch) {
  if (patch) {
    await saveSettings(patch);
    if (page !== tab) return;
  }
  const res = await send(message);
  if (page !== tab) return;
  // 优先复用当前标签页权限。注入失败也可能是页面尚未就绪，授权仅作为可选重试方式。
  accessRetry = isSidePanel() && res.code === 'INJECT_FAILED' && message.action === 'start' &&
    !message.expectedRunToken && !page.incognito && app.site?.autoPermission === false && !app.site.incognito ? message : null;
  if (message.type === 'byok:pick-region') {
    if (!res.ok) throw new Error(res.error || '请刷新页面后重试。');
    if (!isSidePanel()) window.close();
    else flash('请在网页上点选区域，按 Esc 取消。', 'ok');
    return;
  }
  if (!res.ok) flash(res.error || '操作失败', 'err');
  else flashUntil = 0;
  if (isSidePanel()) stateRevision++;
  await refreshPage();
}

ui.grant?.addEventListener('click', () => {
  if (!accessRetry || ui.grant.disabled) return;
  const message = accessRetry;
  perform(async page => {
    const granted = await requestAccess(page.url);
    if (page !== tab) return;
    if (!granted) throw new Error('未获网站权限，可刷新网页后从扩展图标重试。');
    accessRetry = null;
    app.site.autoPermission = true;
    stateRevision++;
    await runPageAction(page, message);
  });
});

ui.scopeGroup.addEventListener('click', (event) => {
  const scope = event.target.closest('button[data-scope]')?.dataset.scope;
  if (!scope || !app || busy || scope === selectedScope()) return;
  pendingScope = scope === activeScope() ? null : scope;
  if (!pendingScope) pendingTarget = '';
  pointMode = null;
  paintControls();
});

function restore() {
  perform(page => runPageAction(page, { type: 'byok:toggle', tabId: page.id, action: 'stop' }));
}

ui.restore.addEventListener('click', restore);
ui.reset.addEventListener('click', () => perform(async page => {
  if (!confirm('清除本站的正文范围和排除区域？当前翻译会停止，自动翻译设置不变。')) return;
  const result = await send({type:'byok:reset-regions', tabId:page.id, expectedUrl:page.url});
  if (page !== tab) return;
  if (!result.ok) throw new Error(result.error || '重置失败');
  reading = null;
  await refreshPage();
  flash('已重置本站区域。', 'ok');
}));
ui.pick.addEventListener('click', () => {
  const req = startRequest('main', selectedMode(), ui.target.value);
  perform(page => runPageAction(page, { ...req, type: 'byok:pick-region' }));
});
ui.refreshTerms.addEventListener('click', () => perform(async page => {
  const res = await sendTab(page.id, {type:'byok:refresh-terms',expectedUrl:page.url,runToken:pageStats?.runToken});
  if (page !== tab) return;
  if (!res?.ok) throw new Error(res?.error || '无法更新术语。');
  await refreshPage();
  flash(res.changed ? '已重新排队 ' + res.changed + ' 段。' : '没有需要更新的段落。','ok');
}));
ui.retry.addEventListener('click', () => perform(async page => {
  const res = await sendTab(page.id, { type: 'byok:retry-failed', expectedUrl:page.url, runToken:pageStats?.runToken });
  if (page !== tab) return;
  if (!res.ok) throw new Error(res.error || '没有可重试的段落。');
  await refreshPage();
}));
ui.translate.addEventListener('click', () => {
  const scope = selectedScope();
  if (scope === activeScope()) return restore();
  const message = startRequest(scope, selectedMode(), ui.target.value);
  perform(page => runPageAction(page, message));
});

async function saveSettings(patch) {
  const current = app;
  const res = await send({ type: 'byok:save-settings', patch });
  if (!res.ok) throw new Error(res.error || '设置保存失败');
  // 仅更新本次保存项，避免新引擎配置与界面上显示的接收方不符。
  for (const key of Object.keys(patch)) current.settings[key] = res.settings[key];
}

ui.modeGroup.addEventListener('click', (event) => {
  const mode = event.target.closest('button[data-mode]')?.dataset.mode;
  if (!mode || busy || !app || mode === selectedMode()) return;
  perform(async page => {
    await saveSettings({ mode });
    if (page !== tab) return;
    if (pendingScope === 'point') pointMode = mode;
    if (pageStats?.active) {
      await sendTab(page.id, { type: 'byok:set-mode', mode });
      if (page === tab) await refreshPage();
    }
  });
});

for (const field of [ui.style, ui.scale]) {
  field.addEventListener('change', () => {
    const value = field === ui.scale ? Number(field.value) : field.value;
    perform(async page => {
      await saveSettings({ [field.id]: value });
      if (page === tab) await refreshPage();
    });
  });
}

ui.target.addEventListener('change', () => {
  const targetLang = ui.target.value;
  // 预选范围时只保存语言。立即重译时校验轮次，防止重启已停止的任务。
  const message = !pendingScope && activeScope() && pageStats.runToken && {
    ...startRequest(activeScope(), pageStats.mode, targetLang),
    expectedRunToken: pageStats.runToken
  };
  perform(async page => {
    if (message) return runPageAction(page, message, { targetLang });
    await saveSettings({ targetLang });
    if (page === tab && pendingScope) pendingTarget = targetLang;
  });
});

ui.auto.addEventListener('change', () => {
  if (!isWebPage() || ui.auto.disabled) return;
  const host = currentHost();
  const want = ui.auto.checked;
  const rule = want ? createSiteRule(tabUrl(), app.settings) : { auto: false };
  perform(async page => {
    if (want) {
      if (!rule.origin) throw new Error('该站点不支持自动翻译');
      if (!app.provider.local && !window.confirm(
        '每次访问 ' + rule.origin + ' 时，自动将正文发送给 ' + app.provider.label +
        '（' + rule.baseUrl + '）翻译吗？' + (app.provider.classic ? '传统翻译不脱敏。' : '')
      )) return;
      if (!(await requestAccess(rule.origin))) throw new Error('未获站点权限，未开启自动翻译。');
      if (page !== tab) return;
    }
    const res = await send({ type: 'byok:set-rule', host, rule, tabId:page.id, expectedUrl:page.url });
    if (page !== tab) return;
    if (!res.ok) throw new Error(res.error || '保存站点规则失败');
    app.rules = res.rules;
    if (want && app.site) app.site.autoPermission = true;
    flash(want ? '下次访问此站点时自动翻译正文' : '已关闭自动翻译', 'ok');
  });
});

ui.options.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

if (ui.sidePanel) {
  ui.sidePanel.addEventListener('click', async () => {
    if (!tab || !chrome.sidePanel) {
      flash('当前 Chrome 不支持侧边栏', 'err');
      return;
    }
    try {
      await chrome.sidePanel.open({ tabId: tab.id });
      window.close();
    } catch (error) {
      flash('无法打开侧边栏。' + (error && error.message ? error.message : '未知错误'), 'err');
    }
  });
}

ui.privacy.addEventListener('click', (event) => {
  event.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL('options.html#privacy') });
});

async function init() {
  for (const style of TRANSLATION_STYLES) ui.style.add(new Option(style.label, style.id));
  for (const scale of TRANSLATION_SCALES) ui.scale.add(new Option(`${scale}%`, scale));

  // 用户可以在 Chrome 中改绑或取消快捷键。
  const commands = await chrome.commands?.getAll().catch(() => []);
  modeShortcut = commands?.find(command => command.name === 'toggle-mode')?.shortcut || '';

  function changePage() {
    resetPage(null);
    refreshPage();
  }
  chrome.tabs.onActivated.addListener(({ windowId }) => {
    if (!tab || tab.windowId === windowId) changePage();
  });
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (tab?.id === tabId && (info.url || info.status === 'loading')) changePage();
  });
  function refreshSettings() {
    stateRevision++;
    if (!busy) refreshPage();
  }
  chrome.permissions.onAdded?.addListener(refreshSettings);
  chrome.permissions.onRemoved?.addListener(refreshSettings);
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes['byok.stats']) {
      latestTotals = changes['byok.stats'].newValue || {};
      paintTotals(latestTotals);
    }
    if (!isWebPage()) return;
    if (area === 'session' && changes['byok.keys']) return refreshSettings();
    if (area !== 'local') return;
    const origin = new URL(tab.url).origin;
    if (changes['byok.glossary'] || changes['byok.siteReading.' + origin]) reading = null;
    if (changes['byok.sitePolicy.' + origin] || changes['byok.settings'] ||
        changes['byok.keys'] || changes['byok.siteRules']) {
      refreshSettings();
    }
  });

  await refreshPage();
  pollTimer = setInterval(async () => {
    if (pollBusy || busy) return;
    pollBusy = true;
    try {
      await refreshPage();
    } finally {
      pollBusy = false;
    }
  }, 1000);
}

window.addEventListener('unload', () => {
  clearInterval(pollTimer);
  clearTimeout(flashTimer);
});

init();
