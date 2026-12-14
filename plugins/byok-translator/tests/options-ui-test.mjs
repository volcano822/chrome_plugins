/* 从仓库加载实际 HTML 和 ES 模块。拦截全部请求，权限、标签、后台和凭证均为测试替身。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { PROVIDERS, getProvider } from '../lib/providers.js';
import { normalizeSettings, TARGET_LANGS } from '../lib/settings.js';
import { withBrowser } from './ui-browser.mjs';

const fixture = 'https://byok-fixture.invalid';
const initial = {
  settings: normalizeSettings({provider: 'deepseek'}),
  provider: getProvider('deepseek'), providers: PROVIDERS, targets: TARGET_LANGS,
  keys: { hasKey: false, scope: 'none' }, rules: {}, permissionOk: true
};

// 在模块脚本之前注入，每次导航都获得一份独立的状态。
function install(state) {
  let tab = { id: 8, windowId: 1, url: 'https://article.invalid/story' };
  window.chrome ||= {};
  const bing = {id:'bing',label:'Bing',baseUrl:'https://edge.microsoft.com/translate/translatetext',model:'standard'};
  const site = {days:0,memoryRevision:'',autoPermission:true,policy:{mode:'inherit'},incognito:false,engines:[bing],
    defaultEngine:{id:'deepseek',label:'DeepSeek',baseUrl:'https://api.deepseek.com/v1',model:'deepseek-flash'}};
  const effective = () => site.policy.mode === 'bound' ? {...site.policy,id:site.policy.provider} : site.policy.mode === 'local'
    ? {id:'local',baseUrl:'',model:'chrome-builtin'} : site.defaultEngine;
  chrome.storage = {onChanged:{addListener(fn) { window.changed = fn; }}};
  if (location.search === '?bound') state.rules = {'article.invalid': {
    auto:true, origin:'https://article.invalid', provider:'bing', baseUrl:bing.baseUrl
  }};
  window.revoke = () => {
    site.engines = [];
    site.error = '权限已失效';
    changed({'byok.keys':{}},'session');
  };
  window.changeModel = () => {
    site.policy = {mode:'bound',provider:'deepseek',baseUrl:site.defaultEngine.baseUrl,model:'deepseek-flash'};
    site.defaultEngine.model = 'deepseek-v4-pro';
    site.engines = [site.defaultEngine];
    changed({'byok.settings':{}},'local');
  };
  window.changeEngine = () => {
    site.policy = {mode:'local'};
    window.holdStats = true;
    changed({['byok.sitePolicy.'+new URL(tab.url).origin]:{}},'local');
  };
  let stats = { active: false };
  let reading = { include: true, excludes: 2 };
  window.updateStats = patch => Object.assign(stats, patch);
  window.updateTotals = stats => {
    state.stats = stats;
    changed({'byok.stats':{newValue:stats}},'local');
  };
  window.switchTab = (id, url, incognito = false) => {
    tab = { id, windowId: 1, url, incognito };
    stats = { active: false };
    window.activated({ tabId: id, windowId: 1 });
  };
  window.calls = [];
  window.errors = [];
  addEventListener('error', (e) => errors.push(e.message));
  addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  window.byId = (id) => document.getElementById(id);
  window.edit = (id, value, type = 'input') => {
    byId(id).value = value;
    byId(id).dispatchEvent(new Event(type, { bubbles: true }));
  };
  window.confirm = text => { window.confirmation = text; return !window.cancelConfirm; };
  chrome.commands = { getAll: async () => [
    {name:'toggle-translate', shortcut:'Alt+T'},
    {name:'toggle-mode', shortcut: location.search === '?unbound' ? '' : location.pathname === '/sidepanel.html' ? 'Alt+Shift+U' : 'Alt+B'}
  ] };
  chrome.tabs = {
    query: async () => [tab], get: async () => tab,
    sendMessage: (_id, msg, cb) => {
      if (msg.type === 'byok:get-stats' && window.holdStats) {
        window.releaseStats = () => cb({ok:true,stats:{active:false}});
        window.holdStats = false;
        return;
      }
      if (msg.type === 'byok:set-mode') stats.mode = msg.mode;
      if (msg.type === 'byok:retry-failed') {
        calls.push(structuredClone(msg));
        stats.retryable = 0;
      }
      if (msg.type === 'byok:refresh-terms') {
        calls.push(structuredClone(msg));
        stats.termsRevision = 'new';
        return cb({ok:true,changed:1});
      }
      cb({ ok: true, stats: structuredClone(stats) });
    },
    onActivated: { addListener(fn) { window.activated = fn; } }, onUpdated: { addListener() {} }
  };
  chrome.permissions = {
    onRemoved: {addListener(fn) { window.revokeAuto = () => {site.autoPermission = false; fn({});}; }},
    onAdded: {addListener(fn) { window.restoreAuto = () => {site.autoPermission = true; fn({});}; }},
    request: ({origins}) => {
      calls.push({type: 'permission', origins});
      if (window.delayGrant) return new Promise(resolve => { window.grant = resolve; });
      return Promise.resolve(!window.deny);
    }
  };
  chrome.runtime = {
    getManifest: () => ({version: '1.0.0'}),
    sendMessage(message, cb) {
      calls.push(structuredClone(message));
      if (message.type === 'byok:get-state' && message.tabId !== undefined) {
        const current = tab.incognito ? {...site,days:0,memoryRevision:'',incognito:true,engines:[]} : site;
        const {id,baseUrl,model} = site.error ? site.defaultEngine : effective();
        return cb(structuredClone({ok:true,...state,site:current,provider:state.providers.find(p=>p.id===id),
          settings:{...state.settings,provider:id,baseUrl,model}}));
      }
      if (message.type === 'byok:set-site-engine') {
        const {mode,provider,baseUrl,model} = message;
        site.policy = mode === 'bound' ? {mode,provider,baseUrl,model} : {mode};
        delete site.error;
        stats = {active:false};
        return cb({ok:true});
      }
      if (message.type === 'byok:set-memory') Object.assign(site,{days:message.days,memoryRevision:'saved-'+message.days});
      if (message.type === 'byok:clear-memory') Object.assign(site,{days:0,memoryRevision:''});
      if (['byok:clear-memory','byok:clear-all'].includes(message.type) && window.deleteFails) {
        if (message.type === 'byok:clear-all') {
          state.provider = state.providers.find(p=>p.id==='local');
          Object.assign(state.settings,{provider:'local',baseUrl:'',model:'chrome-builtin'});
        }
        return cb({ok:false,code:'MEMORY_CLEAR_FAILED',error:'记忆库删除失败'});
      }
      if (message.type === 'byok:get-reading') return cb({ ok:true, ...reading,termsRevision:'new' });
      if (message.type === 'byok:reset-regions') reading = {};
      if (message.type === 'byok:get-glossary') return cb({ ok:true, glossary:{revision:'',enabled:true,entries:[]} });
      if (window.injectFails && (message.type === 'byok:pick-region' || message.action === 'start')) {
        return cb({ok:false,code:'INJECT_FAILED',error:'未能在此网页启动，请刷新重试。'});
      }
      if (message.type === 'byok:toggle') {
        stats = {
          active: message.action === 'start', scope: message.scope, runToken: 'run-' + message.scope,
          mode: message.mode || state.settings.mode, targetLang: message.targetLang || state.settings.targetLang,
          providerId: effective().id, baseUrl: effective().baseUrl, rendered: 0, done: 0, lastError: '',
          skipped: message.scope === 'full' ? 23 : 0,
          failed: message.scope === 'full' ? 2 : 0,
          retryable: message.scope === 'full' ? 1 : 0,
          termsRevision:'old',
          pending: message.scope === 'full' ? 12 : 0,
          translationStyle: state.settings.translationStyle, translationScale: state.settings.translationScale
        };
      } else if (message.type === 'byok:save-settings') {
        Object.assign(state.settings, message.patch);
        for (const key of ['translationStyle', 'translationScale']) {
          if (key in message.patch) stats[key] = message.patch[key];
        }
        state.provider = state.providers.find(p => p.id === state.settings.provider);
      } else if (message.type === 'byok:resident-access') {
        state.settings.residentAccess = message.enabled;
      } else if (message.type === 'byok:set-rule') {
        state.rules[message.host] = message.rule;
      } else if (message.type === 'byok:save-key') {
        state.keys = { hasKey: true, scope: message.scope, endpoint: message.baseUrl, keyHint: 'fixture' };
      }
      const response = structuredClone({ ok: true, ...state, meta: {}, sample: 'fixture' });
      cb?.(response);
      return Promise.resolve(response);
    }
  };
}

await withBrowser('options-ui-test', async ({ send, handlers, evaluate, until }) => {
  const mime = { html: 'text/html', css: 'text/css', js: 'text/javascript' };
  const failures = [];
  handlers.set('Fetch.requestPaused', ({ requestId, request }) => {
    const { origin, pathname } = new URL(request.url);
    const match = /^\/(?:lib\/)?[\w-]+\.(html|css|js)$/.exec(pathname);
    const file = new URL('..' + pathname, import.meta.url);
    const ok = origin === fixture && match && existsSync(file);
    if (!ok && pathname !== '/favicon.ico') failures.push(request.url);
    send('Fetch.fulfillRequest', {
      requestId, responseCode: ok ? 200 : 404,
      responseHeaders: [{name: 'Content-Type', value: (ok ? mime[match[1]] : 'text/plain') + '; charset=utf-8'}],
      body: ok ? readFileSync(file).toString('base64') : ''
    }).catch(error => failures.push(error.message));
  });
  await send('Page.enable');
  await send('Fetch.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + install + ')(' + JSON.stringify(initial) + ')' });
  async function open(path, ready) {
    await send('Page.navigate', { url: fixture + '/' + path });
    await until(`location.href === '${fixture}/${path}' && !!window.byId && document.readyState === 'complete' && (${ready})`);
    assert.deepEqual(await evaluate('errors'), []);
    assert.deepEqual(failures, []);
  }
  const loaded = "byId('provider')?.value === 'deepseek'";
  await open('options.html', loaded);
  assert.equal(await evaluate("byId('skipTargetLanguage')?.checked"), true);
  assert.match(await evaluate("byId('skipTargetLanguage').closest('label').innerText"), /下次.*划词/);
  await evaluate("byId('skipTargetLanguage').click()");
  await until("!byId('skipTargetLanguage').disabled && !byId('skipTargetLanguage').checked");
  assert.deepEqual(await evaluate("calls.at(-1).patch"), { skipTargetLanguage: false });
  for (const id of ['onlineDictionary', 'remoteContext', 'tencentUrlText']) {
    assert.equal(await evaluate(`byId('${id}').checked`), false);
    await evaluate(`byId('${id}').click()`);
    await until(`!byId('${id}').disabled && calls.at(-1).patch?.${id} === true`);
  }
  await evaluate("window.deny=true; byId('residentAccess').click()");
  await until("!byId('residentAccess').disabled && !byId('residentAccess').checked");
  assert.equal(await evaluate("calls.some(m => m.type === 'byok:resident-access')"), false);
  await evaluate("window.deny=false; byId('residentAccess').click()");
  await until("calls.some(m => m.type === 'byok:resident-access' && m.enabled)");
  await evaluate("byId('residentAccess').click()");
  await until("calls.some(m => m.type === 'byok:resident-access' && !m.enabled)");
  assert.ok(await evaluate("!!byId('clearMemory')"), '可单独关闭并删除全部翻译记忆');
  await evaluate("window.cancelConfirm=true; byId('clearMemory').click()");
  assert.match(await evaluate('confirmation'), /所有站点.*记忆/);
  assert.equal(await evaluate("calls.some(m=>m.type==='byok:clear-memory')"), false);
  await evaluate("window.cancelConfirm=false; window.deleteFails=true; byId('clearMemory').click()");
  await until("byId('memoryResult').innerText.includes('删除失败') && !byId('clearMemory').disabled");
  await evaluate("window.deleteFails=false; byId('clearMemory').click()");
  await until("byId('memoryResult').innerText.includes('已清除')");
  assert.deepEqual(await evaluate("calls.at(-1)"), {type:'byok:clear-memory'});
  assert.equal(await evaluate("calls.some(m=>m.type==='byok:clear-all')"), false);
  await evaluate("window.deleteFails=true; edit('apiKey','draft'); byId('clearBtn').click()");
  assert.match(await evaluate('confirmation'), /翻译记忆/);
  assert.match(await evaluate("byId('data').innerText"), /删除失败/);
  assert.equal(await evaluate("byId('provider').value"), 'local','仅记忆删除失败时，已清除的配置不能留在表单中');
  assert.equal(await evaluate("byId('apiKey').value"), '');
  assert.deepEqual(await evaluate('errors'), []);

  await open('options.html?bound', loaded);
  assert.match(await evaluate("byId('siteList').innerText"), /Bing/);
  assert.doesNotMatch(await evaluate("byId('siteList').innerText"), /已暂停/, '不能仅凭全局引擎推断站点授权已暂停');
  await open('options.html?feedback#feedback', "!!document.querySelector('[data-byok-feedback]')");
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: "if (location.hash === '#incognito') chrome.extension={inIncognitoContext:true}"
  });
  await open('options.html?bound#incognito', loaded);
  assert.ok(await evaluate("byId('addSiteBtn').disabled && byId('siteList').querySelector('button').disabled"));
  assert.match(await evaluate("byId('siteMeta').innerText"), /普通窗口/);
  for (const path of ['popup.html', 'sidepanel.html']) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: path === 'popup.html' ? 360 : 280, height: 600, deviceScaleFactor: 1, mobile: false
    });
    const page = {tabId:8,expectedUrl:'https://article.invalid/story'};
    const panel = () => open(path, "byId('siteHost')?.textContent === 'article.invalid'");
    await test(path + ' 保存期限保留引擎选择，应用前禁止启动、重试和授权', async () => {
      await panel();
      await evaluate(`byId('siteSettings').open=true; edit('siteEngine','local','change');
        edit('memoryDays','7','change'); byId('saveMemory').click()`);
      await until("byId('siteSummary').innerText.includes('7 天') && !byId('memoryDays').disabled");
      assert.equal(await evaluate("byId('siteEngine').value"),'local');
      assert.match(await evaluate("byId('siteResult').innerText"),/记忆.*7 天/);
      assert.match(await evaluate("byId('siteReceiver').innerText"),/DeepSeek.*api\.deepseek\.com.*应用后仅使用 Chrome/s);
      assert.match(await evaluate("byId('siteNote').innerText"),/应用/);
      assert.ok(await evaluate(`['translateBtn','pickRegion','retryFailed','refreshTerms','autoToggle','targetLang']
        .every(id=>byId(id).disabled)`));
      await evaluate("byId('translateBtn').click(); byId('autoToggle').click(); byId('saveEngine').click()");
      await until("byId('siteSummary').innerText.includes('仅本机') && !byId('translateBtn').disabled");
      assert.equal(await evaluate("calls.some(m=>m.type==='byok:toggle'||m.type==='byok:set-rule')"),false);
      await evaluate("byId('translateBtn').click()");
      await until("calls.some(m=>m.type==='byok:toggle')");
      assert.equal(await evaluate("calls.find(m=>m.type==='byok:toggle').expectedProvider"),'local');
      await evaluate("edit('siteEngine','inherit','change')");
      assert.ok(await evaluate("byId('translateBtn').textContent==='还原原文' && !byId('translateBtn').disabled"));
      await evaluate("switchTab(3,'https://other.invalid/story')");
      await until("byId('siteHost').innerText==='other.invalid'");
      assert.equal(await evaluate("byId('siteEngine').value"), 'local', '换页重新加载已保存的设置');
    });
    await test(path + ' 应用引擎不清除未保存的自定义天数', async () => {
      await panel();
      await evaluate(`byId('siteSettings').open=true; edit('memoryDays','custom','change');
        edit('memoryCustom','12'); edit('siteEngine','local','change'); byId('saveEngine').click()`);
      await until("byId('siteSummary').innerText.includes('仅本机') && !byId('siteEngine').disabled");
      assert.equal(await evaluate("byId('memoryCustom').value"),'12');
      assert.ok(await evaluate("byId('memoryDays').value==='custom' && !byId('saveMemory').disabled"));
      assert.equal(await evaluate("calls.some(m=>m.type==='byok:set-memory')"),false);
      assert.ok(await evaluate("document.documentElement.scrollWidth <= innerWidth"));
    });
    await test(path + ' 隐身窗口不能申请自动翻译权限或保存规则', async () => {
      await panel();
      await evaluate("switchTab(10,'https://article.invalid/story',true)");
      await until("byId('siteSummary').textContent.includes('隐身')");
      await evaluate("byId('autoToggle').click()");
      assert.ok(await evaluate("byId('autoToggle').disabled"));
      assert.equal(await evaluate("calls.some(m=>m.type==='permission'||m.type==='byok:set-rule')"),false);
    });
    await test(path + ' 自动翻译开关携带目标标签和地址', async () => {
      await panel();
      for (const auto of [true,false]) {
        await evaluate("byId('autoToggle').click()");
        await until(`!byId('autoToggle').disabled && byId('autoToggle').checked===${auto}`);
        const sent = await evaluate("calls.filter(m=>m.type==='byok:set-rule').at(-1)");
        assert.deepEqual({tabId:sent.tabId,expectedUrl:sent.expectedUrl},page);
        assert.equal(sent.rule.auto,auto);
      }
    });
    await test(path + ' 累计用量随存储变更立即更新，清空后归零', async () => {
      await panel();
      await evaluate("updateTotals({requests:1,chars:54})");
      assert.match(await evaluate("byId('statsLine').innerText"),/1 次请求.*54 字符/);
      await evaluate("updateTotals(undefined)");
      assert.match(await evaluate("byId('statsLine').innerText"),/0 次请求.*0 字符/);
    });
    await test(path + ' 同轮请求未返回时暂停估价，保留输入并在返回后重算', async () => {
      await panel();
      await evaluate("byId('translateBtn').click()");
      await until("byId('translateBtn').textContent==='还原原文'");
      await evaluate(`byId('pageUsage').open=true;
        updateStats({model:'deepseek-flash',tokenUsage:{input:1000,output:500},remoteRequests:1})`);
      await until("!byId('estimate').hidden");
      await evaluate(`byId('estimate').open=true; edit('inputPrice','2'); edit('outputPrice','4');
        updateStats({remoteRequests:2,tokenUsage:null,pending:1})`);
      await until("byId('remoteRequests').innerText==='2 次'");
      assert.equal(await evaluate("byId('pageCost').innerText"),'等待用量');
      await evaluate("updateStats({tokenUsage:{input:1500,output:850},pending:0})");
      await until("byId('usageModel').textContent.includes('1500')");
      assert.deepEqual(await evaluate("[byId('inputPrice').value,byId('outputPrice').value,byId('estimate').open]"),['2','4',true]);
      assert.match(await evaluate("byId('pageCost').innerText"),/0\.0064 元/);
      await evaluate("updateStats({model:'other-model'})");
      await until("!byId('estimate').open && !byId('inputPrice').value && !byId('outputPrice').value");
    });
    if (path === 'sidepanel.html') {
      await test('侧边栏未知地址或受限页面不提示新增网站权限', async () => {
        await panel();
        for (const url of [undefined, 'chrome://settings/', 'https://chromewebstore.google.com/detail/demo']) {
          await evaluate(`switchTab(9,${JSON.stringify(url)})`);
          await until("byId('siteHost').textContent==='当前页面'");
          assert.match(await evaluate("byId('siteNote').innerText"),/普通网页.*扩展图标/);
          assert.ok(await evaluate("byId('accessNote').hidden && byId('translateBtn').disabled && byId('pickRegion').disabled"));
        }
        assert.equal(await evaluate("calls.some(m=>m.type==='permission')"),false);
      });
      const temporaryAccess = async () => {
        await panel();
        await evaluate("revokeAuto()");
        await until("calls.filter(m=>m.type==='byok:get-state').length===2 && !byId('translateBtn').disabled");
      };
      await test('侧边栏优先使用临时权限，选区和翻译均不需长期授权', async () => {
        await temporaryAccess();
        await evaluate("byId('pickRegion').click()");
        await until("calls.some(m=>m.type==='byok:pick-region') && !byId('translateBtn').disabled");
        await evaluate("byId('translateBtn').click()");
        await until("byId('translateBtn').textContent==='还原原文'");
        assert.equal(await evaluate("calls.some(m=>m.type==='permission')"),false);
      });
      for (const button of ['pickRegion','translateBtn']) {
        await test('侧边栏 ' + button + ' 首次失败后可拒绝授权或一键授权重试', async () => {
          await temporaryAccess();
          await evaluate("window.injectFails=true; byId('" + button + "').click()");
          await until("!byId('accessNote').hidden");
          assert.match(await evaluate("byId('accessNote').innerText"),/端口.*撤销/);
          assert.ok(await evaluate("document.documentElement.scrollWidth <= innerWidth"));
          assert.equal(await evaluate("calls.some(m=>m.type==='permission')"),false);
          const attempts = "calls.filter(m=>m.type==='byok:pick-region'||m.action==='start').length";
          await evaluate("window.deny=true; byId('grantAccess').click()");
          await until("byId('statusLine').innerText.includes('扩展图标') && !byId('grantAccess').disabled");
          assert.equal(await evaluate(attempts),1);
          await evaluate("window.deny=false; window.injectFails=false; byId('grantAccess').click()");
          await until(attempts+"===2 && byId('accessNote').hidden");
          assert.deepEqual(await evaluate("calls.filter(m=>m.type==='permission').at(-1).origins"),['https://article.invalid/*']);
          assert.deepEqual(await evaluate('errors'),[]);
        });
      }
    }
    await panel();
    assert.deepEqual(await evaluate("calls.find(m=>m.type==='byok:get-state')"),{type:'byok:get-state',...page});
    await evaluate("byId('siteSettings').open=true");
    assert.equal(await evaluate("byId('memoryDays').value"), '0', '初次访问记忆关闭');
    assert.match(await evaluate("byId('siteSettings').innerText"), /个人信息/);
    for (const days of ['7','30']) {
      await evaluate(`edit('memoryDays','${days}','change'); byId('saveMemory').click()`);
      await until(`byId('siteSummary').innerText.includes('${days} 天') && !byId('memoryDays').disabled`);
      assert.deepEqual(await evaluate("calls.filter(m=>m.type==='byok:set-memory').at(-1)"),
        {type:'byok:set-memory',...page,days:Number(days),expectedRevision:days==='7'?'':'saved-7'});
    }
    await evaluate("edit('memoryDays','custom','change')");
    for (const bad of ['0','1.5','31','']) {
      await evaluate(`edit('memoryCustom','${bad}'); byId('saveMemory').click()`);
    }
    assert.equal(await evaluate("calls.filter(m=>m.type==='byok:set-memory').length"), 2);
    await evaluate("edit('memoryCustom','11'); byId('saveMemory').click()");
    await until("byId('siteSummary').innerText.includes('11 天') && !byId('memoryDays').disabled");
    assert.ok(await evaluate("document.documentElement.scrollWidth <= innerWidth"));
    await evaluate("switchTab(10,'https://article.invalid/story',true)");
    await until("byId('siteSettings').innerText.includes('隐身') && byId('memoryDays').disabled");
    assert.ok(await evaluate("byId('siteEngine')?.disabled && byId('saveEngine').disabled"));
    assert.match(await evaluate("byId('siteSettings').innerText"),/普通窗口/);
    assert.equal(await evaluate("byId('memoryDays').value"), '0');
    assert.equal(await evaluate("byId('memoryCustom').value"), '');
    await evaluate("switchTab(8,'https://article.invalid/story')");
    await until("!byId('memoryDays').disabled && byId('memoryDays').value==='custom' && byId('memoryCustom').value==='11'");
    await evaluate("window.deleteFails=true; edit('memoryDays','0','change'); byId('saveMemory').click()");
    await until("byId('siteResult').innerText.includes('删除失败') && !byId('saveMemory').disabled");
    assert.deepEqual(await evaluate("calls.find(m=>m.type==='byok:clear-memory')"), {
      type:'byok:clear-memory',...page,expectedRevision:'saved-11'
    });
    await evaluate("window.deleteFails=false; byId('saveMemory').click()");
    await until("byId('siteResult').innerText.includes('已清除') && !byId('memoryDays').disabled");
    assert.equal(await evaluate("calls.filter(m=>m.type==='byok:clear-memory').length"), 2);
    assert.equal(await evaluate("calls.filter(m=>m.type==='byok:clear-memory').at(-1).expectedRevision"), '');
    assert.equal(await evaluate("calls.some(m=>m.type==='permission'||m.type==='byok:toggle')"), false);
    await evaluate("byId('siteSettings').open=false");
    assert.ok(await evaluate("!!document.querySelector('a[href=\"options.html#glossary\"][target=\"_blank\"]')"));
    assert.equal(await evaluate("byId('providerName').textContent"), initial.provider.label);
    assert.match(await evaluate("byId('statsLine').innerText"), /已完成批次/);
    const scope = `document.querySelector('[data-scope][aria-pressed="true"]')?.dataset.scope`;
    const starts = `calls.filter(m => m.type === 'byok:toggle' && m.action === 'start')`;
    const clickScope = (id) => evaluate(`document.querySelector('[data-scope="${id}"]').click()`);
    const start = async () => {
      await evaluate("byId('translateBtn').click()");
      await until("!byId('translateBtn').disabled && byId('translateBtn').textContent === '还原原文'");
    };
    assert.equal(await evaluate(scope), 'main', '默认只翻译正文');
    assert.equal(await evaluate("byId('pickRegion')?.textContent"),'选区域');
    assert.match(await evaluate("byId('readingInfo').innerText"), /本站正文已限定.*已排除 2 个区域/);
    assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
    await evaluate("byId('resetRegions').click()");
    await until("byId('readingInfo').parentElement.hidden && !byId('translateBtn').disabled");
    if (path === 'popup.html') assert.ok(await evaluate("document.documentElement.scrollHeight <= 600"),
      '默认收起本站设置和用量，普通弹窗无需滚动');
    assert.deepEqual(await evaluate("calls.find(m=>m.type==='byok:reset-regions')"), {
      type:'byok:reset-regions', tabId:8, expectedUrl:'https://article.invalid/story'
    });
    await evaluate(`document.querySelector('[data-mode="hover"]').click()`);
    await until("!byId('modeNote').hidden && !byId('translateBtn').disabled");
    await clickScope('full');
    assert.match(await evaluate("byId('siteNote').textContent"), /导航.*侧栏.*发送/);
    assert.equal(await evaluate(`${starts}.length`), 0, '选范围不发送正文');
    await start();
    assert.equal(await evaluate(`${starts}.at(-1).scope`), 'full');
    const progress = await evaluate("byId('statusLine').innerText");
    assert.match(progress, /待处理 12 段/);
    assert.match(progress, /已跳过 23 段.*目标语言/);
    assert.match(progress, /2 段翻译失败.*原文/);
    assert.ok(await evaluate("byId('statusLine').classList.contains('err')"));
    assert.ok(await evaluate("!!byId('pageUsage')"), '用量单列，和累计统计分开');
    await evaluate(`byId('pageUsage').open=true;
      updateStats({localSegments:3,memoryHits:1,remoteChars:800,remainingChars:119200,remoteRequests:2,
        precisionChars:114,model:'deepseek-flash',tokenUsage:null})`);
    await until("byId('pageUsage').innerText.includes('119,200')");
    const usage = await evaluate("byId('pageUsage').innerText");
    for (const label of [/本机\s*3 段/,/记忆命中\s*1 段/,/网页外发\s*800 字符/,/网页请求\s*2 次/,
      /剩余\s*119,200 字符/,/精译外发\s*114 字符/,/费用未知/]) assert.match(usage,label);
    assert.ok(await evaluate("byId('estimate').hidden"));
    await evaluate("updateStats({tokenUsage:{input:1000,output:500}})");
    await until("!byId('estimate').hidden");
    await evaluate("byId('estimate').open=true; edit('inputPrice','2')");
    assert.match(await evaluate("byId('estimate').innerText"), /deepseek-flash.*api\.deepseek\.com\/v1/s);
    assert.equal(await evaluate("byId('pageCost').innerText"), '费用未知');
    await evaluate("edit('outputPrice','-4')");
    assert.equal(await evaluate("byId('pageCost').innerText"), '费用未知');
    await evaluate("edit('outputPrice','4')");
    assert.match(await evaluate("byId('pageCost').innerText"), /估算.*0\.004 元/);
    assert.equal(await evaluate("calls.some(m=>m.patch?.inputPrice!==undefined||m.patch?.outputPrice!==undefined)"),false);
    assert.ok(await evaluate("document.documentElement.scrollWidth <= innerWidth"));
    await evaluate("updateStats({runToken:'another-run'})");
    await until("byId('pageCost').innerText==='费用未知' && !byId('inputPrice').value && !byId('outputPrice').value");
    await evaluate("byId('estimate').open=true; edit('inputPrice','1'); edit('outputPrice','2'); updateStats({runToken:'run-full',tokenUsage:null})");
    await until("byId('estimate').hidden && byId('pageCost').innerText==='费用未知'");
    await evaluate("byId('pageUsage').open=false");
    await until("!byId('retryFailed').hidden && !byId('retryFailed').disabled");
    await evaluate("byId('retryFailed').click()");
    await until("byId('retryFailed').hidden && !byId('translateBtn').disabled");
    assert.deepEqual(await evaluate("calls.find(m=>m.type==='byok:retry-failed')"), {
      type:'byok:retry-failed', expectedUrl:'https://article.invalid/story', runToken:'run-full'
    });
    const first = await evaluate(`${starts}[0]`);
    assert.equal(first.mode, 'hover');
    assert.equal(first.expectedUrl, 'https://article.invalid/story');
    assert.equal(first.expectedProvider, 'deepseek');
    assert.equal(first.expectedBaseUrl, initial.settings.baseUrl);
    await clickScope('full');
    await clickScope('point');
    assert.ok(await evaluate("document.documentElement.scrollWidth <= innerWidth && byId('restoreBtn').getBoundingClientRect().right <= innerWidth"),
      '显示跳过段落数时，窄屏仍能看到还原按钮');
    assert.equal(await evaluate(`${starts}.length`), 1, '重复选择或准备切换时不重新翻译');
    assert.match(await evaluate("byId('siteNote').textContent"), /Shift/);
    assert.match(await evaluate("byId('translateBtn').textContent"), /切换.*按段/);
    await evaluate("edit('targetLang','fr','change')");
    await until("calls.some(m => m.patch?.targetLang === 'fr') && !byId('translateBtn').disabled");
    assert.equal(await evaluate(`${starts}.length`), 1, '已预选按段时更换语言，不能重发全页');
    await start();
    assert.equal(await evaluate(`${starts}.at(-1).scope`), 'point');
    assert.equal(await evaluate(`${starts}.at(-1).targetLang`), 'fr');
    assert.equal(await evaluate(`${starts}.at(-1).mode`), 'bilingual');
    assert.doesNotMatch(await evaluate("byId('statusLine').innerText"), /跳过|未找到正文/);
    const shortcut = path === 'popup.html' ? 'Alt+B' : 'Alt+Shift+U';
    assert.ok(await evaluate(`document.body.innerText.includes('${shortcut}')`), '应显示自定义或默认的本页切换键');
    await clickScope('full');
    assert.equal(await evaluate("byId('modeNote').hidden"), false, '离开按段后，默认显示方式仍是悬停');
    await evaluate("edit('translationStyle','highlight','change')");
    await until("calls.some(m => m.patch?.translationStyle === 'highlight')");
    await evaluate("edit('translationScale','115','change')");
    await until("calls.some(m => m.patch?.translationScale === 115)");
    assert.equal(await evaluate("byId('translationStyle').value"), 'highlight');
    assert.equal(await evaluate("byId('translationScale').value"), '115');
    assert.equal(await evaluate(`${starts}.length`), 2, '调样式不重发原文');
    await clickScope('point');
    assert.equal(await evaluate("byId('refreshTerms')?.parentElement.hidden"),false);
    await evaluate("byId('refreshTerms').click()");
    await until("byId('refreshTerms').parentElement.hidden && !byId('translateBtn').disabled");
    assert.deepEqual(await evaluate("calls.find(m=>m.type==='byok:refresh-terms')"),{
      type:'byok:refresh-terms',expectedUrl:'https://article.invalid/story',runToken:'run-point'
    });
    await evaluate("edit('targetLang','ja','change')");
    await until(`${starts}.at(-1).targetLang === 'ja' && !byId('translateBtn').disabled`);
    assert.equal(await evaluate(`${starts}.at(-1).scope`), 'point', '切换语言不扩大翻译范围');
    assert.equal(await evaluate(`${starts}.at(-1).expectedRunToken`), 'run-point');
    assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
    await evaluate(`document.querySelector('[data-mode="translation"]').click()`);
    await until("calls.some(m => m.patch?.mode === 'translation')");
    await evaluate("byId('autoToggle').click()");
    await until("calls.some(m => m.type === 'byok:set-rule')");
    assert.deepEqual(await evaluate("calls.find(m => m.type === 'byok:set-rule').rule"), {
      auto: true, origin: 'https://article.invalid', provider: 'deepseek', baseUrl: initial.settings.baseUrl
    });
    assert.equal(await evaluate("calls.some(m => 'scope' in (m.patch || {}))"), false);
    await evaluate("byId('translateBtn').click()");
    await until("calls.some(m => m.action === 'stop') && !byId('translateBtn').disabled");
    assert.equal(await evaluate(`${starts}.length`), 3, '还原不发送原文');
    assert.equal(await evaluate(scope), 'main');
    assert.doesNotMatch(await evaluate("byId('statusLine').innerText"), /跳过/);
    if (path === 'sidepanel.html') {
      assert.equal(await evaluate("calls.filter(m=>m.type==='permission').length"),1,'已获网站权限时仅主动开启自动翻译才调用授权');
      await evaluate("revokeAuto()");
      await until("!byId('autoToggle').checked");
      await clickScope('full');
      await evaluate("window.injectFails = true; byId('translateBtn').click()");
      await until("!byId('accessNote').hidden && !byId('grantAccess').disabled");
      await evaluate("window.injectFails = false; window.delayGrant = true; byId('grantAccess').click()");
      await until("typeof window.grant === 'function'");
      await evaluate("switchTab(9,'https://other.invalid/next'); grant(true)");
      await until("byId('siteHost').textContent === 'other.invalid' && !byId('translateBtn').disabled");
      assert.equal(await evaluate(scope), 'main', '不同标签页不共享临时范围');
      assert.equal(await evaluate(`${starts}.length`), 4, '切换标签页后作废旧授权回调');
      assert.ok(await evaluate("byId('accessNote').hidden"));
    }
    await evaluate("window.delayGrant = false");
    await start();
    assert.equal(await evaluate(`${starts}.at(-1).scope`), 'main');
    assert.match(await evaluate("byId('statusLine').innerText"), /附近未找到正文.*全页/);
    assert.equal(await evaluate("byId('statusLine').className"), 'status-line');
    assert.equal(await evaluate(scope), 'main', '没有正文时仍由用户决定是否扩大范围');
    assert.ok(await evaluate("document.documentElement.scrollWidth <= innerWidth"));
    await evaluate("updateStats({pending:1})");
    await until("byId('statusLine').innerText.includes('待处理 1 段')");
    assert.doesNotMatch(await evaluate("byId('statusLine').innerText"), /未找到正文/);
    await evaluate("updateStats({pending:0,done:1,rendered:1})");
    await until("byId('statusLine').innerText.includes('已翻译 1 段')");
    assert.equal(await evaluate("byId('statusLine').className"), 'status-line ok');
    await clickScope('full');
    await evaluate("byId('restoreBtn').click()");
    await until("!byId('translateBtn').disabled && byId('translateBtn').textContent === '翻译正文'");
    assert.equal(await evaluate(`${starts}.length`), path==='sidepanel.html' ? 5 : 4, '预选全页仍可直接还原');
    if (path === 'sidepanel.html') {
      await evaluate("byId('pickRegion').click()");
      await until("calls.some(m=>m.type==='byok:pick-region')");
      const pick = await evaluate("calls.find(m=>m.type==='byok:pick-region')");
      assert.equal(pick.expectedUrl,'https://other.invalid/next');
      assert.equal(pick.expectedProvider,'deepseek');
      assert.equal(await evaluate(`${starts}.length`),5,'打开选区不翻译');
    }
    assert.deepEqual(await evaluate('errors'), []);
    await open(path+'?bound', "byId('siteHost')?.textContent === 'article.invalid'");
    await evaluate("byId('siteSettings').open=true");
    const policyChanges = "calls.filter(m=>m.type==='byok:set-site-engine')";
    const selectEngine = (id) => evaluate(`edit('siteEngine','${id}','change'); byId('saveEngine').click()`);
    await selectEngine('local');
    await until("!byId('siteEngine').disabled && byId('siteSummary').innerText.includes('仅本机')");
    assert.deepEqual(await evaluate(`${policyChanges}.at(-1)`), {type:'byok:set-site-engine',...page,mode:'local'});
    assert.equal(await evaluate("byId('autoToggle').checked"), false);
    await evaluate("window.cancelConfirm=true");
    await selectEngine('inherit');
    assert.match(await evaluate('confirmation'), /article\.invalid.*DeepSeek.*api\.deepseek\.com\/v1/s);
    await selectEngine('bing');
    assert.match(await evaluate('confirmation'), /article\.invalid.*Bing.*edge\.microsoft\.com\/translate\/translatetext/s);
    assert.equal(await evaluate(`${policyChanges}.length`),1);
    assert.equal(await evaluate(`${starts}.length`),0);
    await evaluate("window.cancelConfirm=false");
    await selectEngine('bing');
    await until("byId('autoToggle').checked && !byId('siteEngine').disabled");
    assert.equal(await evaluate("typeof window.revokeAuto"),'function');
    await evaluate("revokeAuto()");
    await until("!byId('autoToggle').checked && !byId('autoToggle').disabled");
    assert.match(await evaluate("byId('autoToggle').parentElement.innerText"), /暂停/);
    await evaluate("restoreAuto()");
    await until("byId('autoToggle').checked");
    assert.deepEqual(await evaluate(`${policyChanges}.at(-1)`), {
      type:'byok:set-site-engine',...page,mode:'bound',provider:'bing',
      baseUrl:'https://edge.microsoft.com/translate/translatetext',model:'standard'
    });
    assert.ok(await evaluate("document.documentElement.scrollWidth <= innerWidth"));
    await evaluate("edit('targetLang','ja','change')");
    assert.deepEqual(await evaluate("calls.find(m=>m.type==='byok:save-settings').patch"),{targetLang:'ja'});
    await start();
    assert.equal(await evaluate(`${starts}.at(-1).expectedProvider`),'bing');
    assert.equal(await evaluate(`${starts}.at(-1).expectedBaseUrl`),'https://edge.microsoft.com/translate/translatetext');
    await evaluate("byId('translateBtn').click()");
    await until("!byId('translateBtn').disabled && byId('translateBtn').textContent==='翻译正文'");
    await evaluate("revoke()");
    await until("byId('translateBtn').disabled && byId('autoToggle').disabled && byId('statusLine').innerText.includes('权限已失效')");
    assert.ok(await evaluate("byId('pickRegion').disabled && !byId('siteEngine').disabled && !byId('autoToggle').checked"));
    await selectEngine('inherit');
    await until("!byId('translateBtn').disabled && byId('siteEngine').value==='inherit'");
    assert.deepEqual(await evaluate(`${policyChanges}.at(-1)`), {
      type:'byok:set-site-engine',...page,mode:'inherit',provider:'deepseek',
      baseUrl:'https://api.deepseek.com/v1',model:'deepseek-flash'
    }, '保存时锁定用户确认的默认接收方');
    assert.equal(await evaluate(`${starts}.length`),1,'调整站点策略不重发原文');
    await evaluate("changeModel()");
    await until("byId('siteSummary').innerText.includes('已绑定')");
    assert.match(await evaluate("byId('siteReceiver').innerText"), /deepseek-flash/, '已绑定的模型不随默认模型变化');
    await selectEngine('deepseek');
    assert.match(await evaluate('confirmation'), /deepseek-v4-pro/);
    assert.equal(await evaluate(`${policyChanges}.at(-1).model`), 'deepseek-v4-pro');
    await evaluate("changeEngine()");
    await until("typeof window.releaseStats==='function'");
    assert.equal(await evaluate("byId('providerName').innerText"),'DeepSeek');
    await evaluate("byId('translateBtn').click()");
    assert.equal(await evaluate(`${starts}.at(-1).expectedProvider`),'deepseek','刷新未完成时保持已展示的接收方');
    await evaluate("releaseStats()");
    await evaluate("switchTab(9,'chrome://settings/')");
    await until("byId('siteSettings').hidden && byId('siteHost').innerText==='当前页面'");
    assert.deepEqual(await evaluate("calls.filter(m=>m.type==='byok:get-state').at(-1)"), {type:'byok:get-state'});
    assert.deepEqual(await evaluate('errors'), []);
  }
  await open('sidepanel.html?unbound', "byId('siteHost')?.textContent === 'article.invalid'");
  await evaluate("byId('translateBtn').click()");
  await until("byId('translateBtn').textContent === '还原原文'");
  assert.equal(await evaluate("byId('modeNote').textContent"), '', '未绑定时不提示快捷键，辅助阅读器也不朗读');
  await send('Emulation.setDeviceMetricsOverride', { width: 960, height: 900, deviceScaleFactor: 1, mobile: false });
  for (const button of ['testBtn', 'saveKey']) {
    await open('options.html?flow=' + button, loaded);
    await evaluate(`window.delayGrant=true; edit('apiKey','fixture-old'); byId('${button}').click()`);
    await until("typeof window.grant === 'function'");
    assert.deepEqual(await evaluate('calls.at(-1).origins'), ['https://api.deepseek.com/*']);
    await evaluate("edit('provider','openai','change')");
    await until("calls.some(m => m.patch?.provider === 'openai')");
    assert.equal(await evaluate("byId('apiKey').value"), '', '切换引擎清空原密钥');
    await evaluate("window.delayGrant=false; edit('apiKey','fixture-new'); window.grant(true)");
    // 模拟后台同步回调，每次 evaluate 之间会清空授权后的 Promise 微任务队列。
    assert.deepEqual(await evaluate("calls.filter(m => ['byok:save-key','byok:test'].includes(m.type))"),
      [], '原引擎的授权回调必须作废 ' + button);
    assert.equal(await evaluate("byId('apiKey').value"), 'fixture-new');
    await evaluate("byId('saveKey').click()");
    await until("calls.some(m => m.type === 'byok:save-key')");
    const saved = await evaluate("calls.find(m => m.type === 'byok:save-key')");
    assert.equal(saved.provider, 'openai');
    assert.equal(saved.baseUrl, getProvider('openai').baseUrl);
    assert.equal(saved.key, 'fixture-new');
    assert.deepEqual(await evaluate('errors'), []);
  }
  assert.deepEqual(failures, []);
  console.log('options-ui-test: 3 pages passed, 0 failed');
});
