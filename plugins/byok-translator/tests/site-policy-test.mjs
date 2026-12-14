/* 直接驱动扩展的消息入口，浏览器存储、注册表和网络由内存替代。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as site from '../lib/site-reading.js';
import * as settings from '../lib/settings.js';

let dispatch, onInstalled, onCommand, onMenu;
const menus = new Map();
const listener = { addListener() {} };
const scripts = new Map();
const requested = new Set();
const grants = new Set();
const pages = [];
const area = () => {
  const values = new Map();
  return {
    async get(k) {
      const keys = typeof k === 'string' ? [k] : k || [...values.keys()];
      return structuredClone(Object.fromEntries(keys.filter(key => values.has(key)).map(key => [key, values.get(key)])));
    },
    async set(obj) { for (const [k,v] of Object.entries(obj)) values.set(k, structuredClone(v)); },
    async clear() { values.clear(); },
    async remove(k) { for (const key of [k].flat()) values.delete(key); },
    async setAccessLevel() {}
  };
};
const ext = 'chrome-extension://policytest/';
globalThis.chrome = {
  storage: {local:area(),session:area(),onChanged:listener},
  runtime: {id:'policytest', getURL:p=>ext+p, getManifest:()=>JSON.parse(readFileSync(new URL('../manifest.json',import.meta.url))),
    onMessage:{addListener(f){dispatch=f;}},onStartup:listener,
    onInstalled:{addListener(f){onInstalled=f;}}},
  permissions: {
    async contains({origins}){return origins.every(o=>grants.has(o));},
    async remove({origins}){for(const p of origins) grants.delete(p);return true;},
    onRemoved:listener, onAdded:listener
  },
  scripting: {
    async getRegisteredContentScripts(){return [...scripts.values()];},
    async registerContentScripts(items){for (const s of items) scripts.set(s.id,s);},
    async unregisterContentScripts({ids}){for(const id of ids) scripts.delete(id);}
  },
  tabs: {onRemoved:listener,query:async()=>[],create:async p=>pages.push(p),sendMessage:async()=>({ok:true})},
  commands:{onCommand:{addListener(f){onCommand=f;}}},
  contextMenus:{
    onClicked:{addListener(f){onMenu=f;}},
    async removeAll(){menus.clear();},
    create(item){menus.set(item.id,item);}
  }
};
globalThis.fetch=async url=>{requested.add(String(url));throw Error('no network during test');};
globalThis.indexedDB = {
  async databases() { return []; },
  deleteDatabase() {
    const request = {};
    queueMicrotask(() => request.onsuccess());
    return request;
  }
};
await import('../background.js');
const article='https://example.org:8443/docs';
function send(type, fields={}, url='') {
  const sender = {id:'policytest',url:url||ext+'options.html',...(url ? {tab:{id:9,url},frameId:0,documentId:'doc-current'}: {})};
  return new Promise(resolve=>dispatch({type:'byok:'+type,...fields},sender,resolve));
}
const save=patch=>send('save-settings',{patch});
const page=(url=article)=>send('page-config',{},url);
const host='example.org';
const grantRule=rule=>send('set-rule',{host,rule});
function messageFrom(url, fields, tab) {
  return new Promise(resolve=>dispatch(fields,{id:'policytest',url,tab,frameId:0},resolve));
}
grants.add('https://example.org/*');
grants.add('https://edge.microsoft.com/*');

test('限当前页保存结构规则，隔离端口，无痕禁写，清除不改自动授权',async()=>{
  const beforeSend = chrome.tabs.sendMessage;
  const tab = {id:9,url:article};
  const commands = [];
  chrome.tabs.get = async()=>tab;
  chrome.scripting.executeScript = async()=>[{documentId:'doc-current',result:true}];
  chrome.tabs.sendMessage = async(id,msg)=>{ commands.push(msg); return {ok:true}; };
  try {
    const fields = {expectedUrl:article,tabId:tab.id};
    const save = {action:'include',selector:'section.post-body',expectedUrl:article};
    assert.equal((await send('save-region',save,article)).ok,false,'未从扩展打开选区');
    assert.equal((await send('pick-region',fields)).ok,true);
    const ticket = commands.findLast(msg=>msg.type==='byok:pick-region').ticket;
    assert.ok(ticket);
    assert.equal((await send('save-region',{...save,ticket},article)).ok,true);
    assert.equal((await send('save-region',{...save,ticket},article)).ok,false,'不能重复使用');
    const run = await send('begin-run',{},article);
    assert.equal(run.reading.include,save.selector);
    assert.equal((await page()).auto,false);
    assert.equal((await page('https://example.org/docs')).reading.include,'');
    assert.equal((await send('reset-regions',fields,article)).ok,false);
    tab.incognito=true;
    assert.equal((await send('reset-regions',fields)).ok,false);
    tab.incognito=false;
    assert.equal((await send('reset-regions',{...fields,expectedUrl:'https://elsewhere.example/'})).ok,false);
    assert.equal((await send('reset-regions',fields)).ok,true);
    assert.ok(commands.some(msg=>msg.type==='byok:stop'));
    assert.equal((await page()).reading.include,'');
    assert.equal((await send('begin-run',{readingRevision:run.reading.revision},article)).ok,false,'重置后旧配置不得启动');
    await send('pick-region',fields);
    const oldTicket=commands.findLast(msg=>msg.type==='byok:pick-region').ticket;
    await send('toggle',{tabId:9,action:'stop'});
    assert.equal((await send('save-region',{...save,ticket:oldTicket},article)).ok,false,'停止时撤销旧授权');
    assert.equal((await send('prepare-local-terms',{runToken:run.runToken,items:[{id:'a',text:'Hello'}]},article)).ok,false);
    assert.equal((await page()).auto,false);
  } finally {
    chrome.tabs.sendMessage=beforeSend;
    delete chrome.tabs.get;
    delete chrome.scripting.executeScript;
  }
});

test('联网词典、语境与全站常驻均需显式授权',async()=>{
  const s=(await page()).settings;
  assert.equal(s.onlineDictionary,false);
  assert.equal(s.remoteContext,false);
  assert.equal(s.residentAccess,false);
  const changed=await save({onlineDictionary:true,remoteContext:true});
  assert.equal(changed.settings.onlineDictionary,true);
  assert.equal(changed.settings.remoteContext,true);
});
test('未绑定接收方的旧站点规则只能启动 Chrome 本地翻译',async()=>{
  await chrome.storage.local.set({'byok.siteRules':{[host]:{auto:true}}});
  await save({provider:'local'});
  assert.equal((await page()).auto,true);
  await save({provider:'bing'});
  assert.equal((await page()).auto,false);
});
test('自动站点绑定来源、引擎和接口，配置变化后不再静默启动',async()=>{
  const settings=(await save({provider:'bing'})).settings;
  const rule={auto:true,origin:'https://example.org:8443',provider:'bing',baseUrl:settings.baseUrl};
  const saved=await grantRule(rule);
  assert.equal(saved.ok,true,saved.error);
  assert.equal((await page()).auto,true);
  assert.equal((await page('https://example.org/docs')).auto,false);
  assert.equal((await page('http://example.org:8443/docs')).auto,false);
  await save({provider:'volcengine'});
  assert.equal((await page()).auto,false);
  assert.equal((await grantRule(rule)).ok,false);
  assert.equal((await send('begin-run',{auto:true,provider:'volcengine'},article)).ok,false);
  assert.equal((await send('begin-run',{provider:'bing',baseUrl:settings.baseUrl},article)).ok,false);
  const cfg=(await save({provider:'custom',baseUrl:'https://api.example.org/v1'})).settings;
  assert.equal((await grantRule({...rule,provider:'custom',baseUrl:cfg.baseUrl})).ok,true);
  assert.equal((await page()).auto,true);
  await save({baseUrl:'https://api.example.org/other'});
  assert.equal((await page()).auto,false);
});
test('扩展反馈只在独立扩展页内打开，不把网页地址传入 URL',async()=>{
  const result=await send('open-feedback',{},article);
  assert.equal(result.ok,true);
  assert.deepEqual(pages,[{url:ext+'options.html#feedback'}]);
});
test('站点权限可选，启用与关闭全站常驻动态注册和注销脚本',async()=>{
  const manifest=chrome.runtime.getManifest();
  for (const pattern of ['https://*/*','http://*/*']){
    assert.ok(!manifest.host_permissions.includes(pattern));
    assert.ok(manifest.optional_host_permissions.includes(pattern));
    assert.ok(!manifest.content_scripts?.some(s=>s.matches.includes(pattern)));
    grants.add(pattern);
  }
  const r=await send('resident-access',{enabled:true});
  assert.equal(r.ok,true,r.error);
  assert.ok([...scripts.values()].some(s=>s.js.includes('ball.js')&&s.js.includes('selection.js')));
  const off=await send('resident-access',{enabled:false});
  assert.equal(off.ok,true,off.error);
  assert.ok(![...scripts.values()].some(s=>s.matches.includes('https://*/*')));
  assert.equal(grants.has('https://*/*'),false);
  assert.equal(requested.size,0);
});

test('关闭常驻后可在已注入的页上再次手动启用划词和悬浮球', async () => {
  const received=[];
  chrome.tabs.sendMessage=async(id,msg)=>{received.push(msg);return {ok:true};};
  const result=await send('toggle',{tabId:9, action:'start'});
  assert.equal(result.ok,true);
  for (const type of ['byok:selection-enabled','byok:floating-ball']) {
    assert.ok(received.some(msg=>msg.type===type && msg.enabled),type);
  }
});

test('撤销联网词典时并行保存显示偏好不会把授权重新打开', async () => {
  await save({ onlineDictionary: true });
  await Promise.all([save({onlineDictionary:false}), save({mode:'hover'})]);
  const { settings }=await page();
  assert.equal(settings.onlineDictionary,false);
  assert.equal(settings.mode,'hover');
});

test('全页和按段仅由扩展界面手动指定，站点规则始终限正文', async () => {
  const starts=[];
  chrome.tabs.sendMessage=async(id,msg)=>{if(msg.type==='byok:start') starts.push(msg);return {ok:true};};
  const expected={expectedUrl:article, expectedProvider:'local',expectedBaseUrl:''};
  for (const scope of ['full','point','unknown']) {
    await send('toggle',{tabId:9,action:'start',scope,...expected});
  }
  await send('toggle',{action:'start',scope:'full'},article);
  assert.deepEqual(starts.map(msg=>msg.scope),['full','point','main','main']);
  for (const [key,value] of Object.entries(expected)) assert.equal(starts[0][key],value);
  const settings=(await save({provider:'local',scope:'full'})).settings;
  assert.equal(settings.scope,undefined);
  await grantRule({auto:true,origin:new URL(article).origin,provider:'local',baseUrl:settings.baseUrl});
  assert.equal((await page()).auto,true);
  assert.equal((await send('begin-run',{auto:true,scope:'full',provider:'local'},article)).code,'PRIVACY_CHANGED');
});

test('更改样式只通知已打开的标签页，不重启翻译', async () => {
  const received=[];
  const query=chrome.tabs.query;
  chrome.tabs.query=async()=>[{id:9},{id:10}];
  chrome.tabs.sendMessage=async(id,msg)=>{if(id===10) throw Error('not injected'); received.push(msg);};
  try {
    const patch={translationStyle:'highlight',translationScale:115};
    assert.equal((await save(patch)).ok,true);
    await save(patch);
    assert.deepEqual(received,[{type:'byok:set-style',...patch}]);
  } finally {
    chrome.tabs.query=query;
  }
});

test('移除规则释放独立的站点授权，清空后仅保留清单必需的主机权限', async () => {
  chrome.permissions.getAll=async()=>({origins:[...grants]});
  grants.add('https://relay.example.net/*');
  const s=(await save({provider:'local'})).settings;
  const binding={auto:true,origin:'https://example.org:8443',provider:'local',baseUrl:s.baseUrl};
  assert.equal((await grantRule(binding)).ok,true);
  assert.equal((await grantRule({auto:false})).ok,true);
  assert.equal(grants.has('https://example.org/*'),false);
  assert.equal(grants.has('https://relay.example.net/*'),true);
  assert.equal((await send('clear-all')).ok,true);
  assert.deepEqual([...grants],['https://edge.microsoft.com/*']);
});

test('保留 Alt+T，Alt+B 和网页右键可在翻译时切换显示方式', async () => {
  const {commands}=chrome.runtime.getManifest();
  assert.equal(commands['toggle-translate'].suggested_key.default,'Alt+T');
  assert.equal(commands['toggle-mode']?.suggested_key.default,'Alt+B');
  onInstalled();
  await new Promise(resolve => setImmediate(resolve));
  const item=menus.get('byok-toggle-mode');
  assert.equal(item?.parentId,'byok-menu');
  assert.match(item.title,/对照.*仅译文.*先翻译/);
  assert.ok(item.contexts.includes('page'));
});

test('Alt+T 仍在触发快捷键的页面启动正文或还原原文', async () => {
  const calls=[];
  let active=false;
  chrome.tabs.sendMessage=async(id,msg)=>{
    calls.push([id,msg.type,msg.scope]);
    return {ok:true,active};
  };
  await onCommand('toggle-translate',{id:15});
  active=true;
  await onCommand('toggle-translate',{id:15});
  assert.deepEqual(calls.filter(([,type])=>type==='byok:start'||type==='byok:stop'),[
    [15,'byok:start','main'],[15,'byok:stop',undefined]
  ]);
});

test('显示切换只发往触发操作的标签页，不更改偏好或重新翻译', async () => {
  const before=(await page()).settings;
  const calls=[];
  chrome.tabs.query=async()=>[{id:12}];
  chrome.tabs.sendMessage=async(id,msg)=>{calls.push([id,msg.type]);return {ok:true,active:true};};
  await onCommand('toggle-mode',{id:9});
  await onMenu({menuItemId:'byok-toggle-mode'},{id:10});
  await onCommand('toggle-mode');
  assert.deepEqual(calls,[9,10,12].flatMap(id=>[[id,'byok:ping'],[id,'byok:toggle-mode']]));
  assert.deepEqual((await page()).settings,before);
  assert.equal(requested.size,0);
});

test('未翻译或未注入时不启动任务，内容脚本不能代替浏览器触发切换', async () => {
  const calls=[];
  chrome.tabs.sendMessage=async(id,msg)=>{
    calls.push([id,msg.type]);
    if(id===10) throw Error('not injected');
    return {ok:true,active:false};
  };
  chrome.scripting.insertCSS=async()=>calls.push('insertCSS');
  chrome.scripting.executeScript=async()=>calls.push('executeScript');
  chrome.action={openPopup:async()=>calls.push('popup')};
  await onCommand('toggle-mode',{id:9});
  await onMenu({menuItemId:'byok-toggle-mode'},{id:10});
  assert.equal((await send('toggle-mode',{tabId:12},article)).ok,false);
  assert.deepEqual(calls,[[9,'byok:ping'],[10,'byok:ping']]);
});

const origin = 'https://docs.example:8443';
const other = 'https://docs.example:8444';
const defaults = { days: 0, memoryRevision: '', policy: { mode: 'inherit' } };
const bound = { mode: 'bound', provider: 'custom', baseUrl: 'https://relay.example:8443/v2', model: 'translator' };

test('并行添加和移除站点时保留其他操作，撤销不因下一次启动恢复', async () => {
  const a='one.example', b='two.example', c='three.example';
  for (const name of [a,b,c]) grants.add('https://'+name+'/*');
  const change=(host, enabled)=>send('set-rule',{host,rule:enabled
    ? {auto:true,origin:'https://'+host,provider:'local',baseUrl:''} : {auto:false}});
  await save({provider:'local'});
  for (const name of [a,b]) assert.ok((await change(name,true)).ok);
  // 主机访问权限仍有效时，同样必须撤销自动翻译。
  const getAll=chrome.permissions.getAll;
  chrome.permissions.getAll=async()=>({origins:[]});
  try {
    const results=await Promise.all([change(a,false),change(b,false),change(c,true)]);
    assert.ok(results.every(result=>result.ok));
    assert.deepEqual(Object.keys((await send('get-rules')).rules),[c]);
    onInstalled();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual([...scripts.keys()],['byok-auto-'+c]);
    assert.equal((await page('https://'+a+'/')).auto,false);
    assert.equal((await page('https://'+b+'/')).auto,false);
    assert.equal((await page('https://'+c+'/')).auto,true);
  } finally {
    chrome.permissions.getAll=getAll;
    await send('clear-all');
  }
});

test('注册失败恢复原规则和脚本，注销失败仍撤销授权并提示用户',async()=>{
  const register=chrome.scripting.registerContentScripts;
  const unregister=chrome.scripting.unregisterContentScripts;
  const rule={auto:true,origin:new URL(article).origin,provider:'local',baseUrl:''};
  const pattern='https://example.org/*';
  const getAll=chrome.permissions.getAll;
  chrome.permissions.getAll=async()=>({origins:[...grants]});
  grants.add(pattern);
  await save({provider:'local'});
  try {
    assert.ok((await grantRule(rule)).ok);
    chrome.scripting.registerContentScripts=async()=>{
      chrome.scripting.registerContentScripts=register;
      throw Error('注册失败');
    };
    assert.equal((await grantRule({...rule,origin:'https://example.org'})).ok,false);
    assert.equal((await page()).auto,true);
    assert.ok(scripts.has('byok-auto-'+host));
    chrome.scripting.unregisterContentScripts=async()=>{throw Error('注销失败');};
    const revoked=await grantRule({auto:false});
    assert.equal(revoked.ok,false);
    assert.equal((await page()).auto,false);
    assert.equal(grants.has(pattern),false);
  } finally {
    chrome.scripting.registerContentScripts=register;
    chrome.scripting.unregisterContentScripts=unregister;
    chrome.permissions.getAll=getAll;
    await send('clear-all');
  }
});

test('卡片规则只接受固定格式的指纹，损坏的排除规则必须阻止读取',async()=>{
  const origin='https://cards.example';
  const hash='card:v1:'+'a'.repeat(32)+':'+'f'.repeat(64)+':';
  const selector=hash+'main > ul';
  for (const failure of [hash+'body',hash+'article#profile',hash+'main > ul:nth-child(3)',hash+'https://cards.example/p',selector+'\n']) {
    await assert.rejects(site.writeSite(origin,'include',failure));
  }
  const region=await site.writeSite(origin,'include',selector);
  assert.equal((await site.readSite(origin)).include,selector);
  await chrome.storage.local.set({['byok.siteReading.'+origin]:{...region,exclude:[selector+'?user=test']}});
  await assert.rejects(site.readSite(origin));
  await site.writeSite(origin,'reset');
});

test('安装时读到空设置后，不能用默认值覆盖首次保存的引擎',async()=>{
  const storage=chrome.storage.local;
  await storage.remove('byok.settings');
  const get=storage.get;
  let resume, started;
  const paused=new Promise(resolve=>{started=resolve;});
  const gate=new Promise(resolve=>{resume=resolve;});
  storage.get=async key=>{
    const value=await get(key);
    if(key==='byok.settings') {
      storage.get=get;
      started();
      await gate;
    }
    return value;
  };
  try {
    onInstalled();
    await paused;
    const result=await save({provider:'ollama',baseUrl:'http://localhost:11434/v1',model:'first'});
    assert.ok(result.ok);
    resume();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal((await page()).settings.provider,'ollama');
  } finally {
    storage.get=get;
    resume();
    await save({provider:'local'});
  }
});

test('过期设置页不能把默认引擎改回旧接口，比较快照不写入设置',async()=>{
  const before=(await save({provider:'ollama',baseUrl:'http://localhost:11434/v1',model:'old'})).settings;
  const expectedEngine={provider:before.provider,baseUrl:before.baseUrl,model:before.model};
  await save({provider:'local'});
  const stale=await save({...expectedEngine,model:'new',expectedEngine});
  assert.equal(stale.ok,false);
  assert.equal((await page()).settings.provider,'local');
  const current=(await page()).settings;
  const result=await save({...expectedEngine,expectedEngine:current});
  assert.equal(result.ok,true);
  assert.equal(result.settings.model,'old');
  assert.equal('expectedEngine' in (await chrome.storage.local.get('byok.settings'))['byok.settings'],false);
  await save({provider:'local'});
});

test('隐身窗口不能写入评价，普通窗口仍可记录',async()=>{
  const feedback={type:'byok:word-feedback',word:'test',vote:'up'};
  const tab={id:8,url:article,incognito:true};
  assert.equal((await messageFrom(article,{type:'byok:page-config'},tab)).incognito,true);
  assert.equal((await messageFrom(article,feedback,tab)).ok,false);
  assert.deepEqual(await chrome.storage.local.get('byok.wordFeedback'),{});
  assert.equal((await messageFrom(article,feedback,{...tab,incognito:false})).ok,true);
  const feedbackData=(await chrome.storage.local.get('byok.wordFeedback'))['byok.wordFeedback'];
  assert.deepEqual(feedbackData.map(item=>item.word),['test']);
});

test('弹窗和侧栏的自动授权核对实际标签、来源，隐身不能增删规则',async()=>{
  const tab={id:8,url:article,incognito:true};
  const origin=new URL(article).origin;
  const enabled={type:'byok:set-rule',host,rule:{auto:true,origin,provider:'local',baseUrl:''}};
  const disabled={...enabled,rule:{auto:false}};
  const fields={tabId:tab.id,expectedUrl:tab.url};
  await save({provider:'local'});
  chrome.tabs.get=async()=>({...tab});
  grants.add('https://example.org/*');
  try {
    for (const path of ['popup.html','sidepanel.html']) {
      const endpoint=ext+path;
      tab.incognito=true;
      assert.equal((await messageFrom(endpoint,{...enabled,...fields})).ok,false);
      assert.equal((await messageFrom(ext+'options.html',enabled,tab)).ok,false);
      tab.incognito=false;
      assert.equal((await messageFrom(endpoint,enabled)).ok,false);
      assert.equal((await messageFrom(endpoint,{...enabled,...fields,expectedUrl:article+'/old'})).ok,false);
      assert.equal((await messageFrom(endpoint,{...enabled,...fields,rule:{...enabled.rule,origin:'https://example.org'}})).ok,false);
      assert.equal((await page()).auto,false);
      assert.equal((await messageFrom(endpoint,{...enabled,...fields})).ok,true);
      tab.incognito=true;
      assert.equal((await messageFrom(endpoint,{...disabled,...fields})).ok,false);
      assert.equal((await page()).auto,true);
      tab.incognito=false;
      assert.equal((await messageFrom(endpoint,{...disabled,...fields})).ok,true);
      grants.add('https://example.org/*');
    }
  } finally {
    delete chrome.tabs.get;
    await send('clear-all');
  }
});

test('默认无记忆，期限只接受 0–30 的整数，绝不按主机共享', async () => {
  assert.equal((await site.readSite(origin)).days, 0);
  assert.deepEqual(await site.readPolicy(origin), defaults);
  const first = await site.setMemoryDays(origin, 1);
  assert.ok(first.memoryRevision);
  for (const days of ['7', null, true, -1, 0.5, 31, NaN, Infinity]) {
    await assert.rejects(site.setMemoryDays(origin, days));
  }
  for (const bad of [origin + '/secret', origin + '?query', 'file:///sample', 'null']) {
    await assert.rejects(site.setMemoryDays(bad, 7));
    await assert.rejects(site.setSiteEngine(bad, { mode: 'local' }));
  }
  assert.deepEqual(await site.readPolicy(origin), first);
  const changed = await site.setMemoryDays(origin, 30);
  assert.equal(changed.days, 30);
  assert.notEqual(changed.memoryRevision, first.memoryRevision);
  for (const url of [other, 'http://docs.example:8443', 'https://sub.docs.example:8443']) {
    assert.deepEqual(await site.readPolicy(url), defaults);
  }
  await site.setMemoryDays(origin, 0);
  assert.deepEqual(await site.readPolicy(origin), defaults);
  assert.notEqual((await site.setMemoryDays(origin, 30)).memoryRevision, changed.memoryRevision);
  await site.setMemoryDays(origin, 0);
});

test('引擎、期限与区域并发保存，重置或损坏区域不影响本站限制', async () => {
  const [enabled, , , reading] = await Promise.all([
    site.setMemoryDays(origin, 7), site.setSiteEngine(origin, { ...bound, apiKey: 'SECRET' }),
    site.writeSite(origin, 'include', 'article'), site.readSite(origin)
  ]);
  const expected = { days: 7, memoryRevision: enabled.memoryRevision, policy: bound };
  assert.deepEqual(reading, { include: 'article', exclude: [], revision: reading.revision, ...expected });
  assert.ok(reading.revision);
  assert.doesNotMatch(JSON.stringify(await chrome.storage.local.get(null)), /SECRET/);
  assert.deepEqual(await site.readPolicy(other), defaults);
  await chrome.storage.local.set({ ['byok.siteReading.' + origin]: { include: 'body' } });
  await assert.rejects(site.readSite(origin));
  assert.deepEqual(await site.readPolicy(origin), expected);
  await site.writeSite(origin, 'reset');
  assert.deepEqual(await site.readPolicy(origin), expected);
  await site.setMemoryDays(origin, 0);
  await site.setSiteEngine(origin, { mode: 'inherit' });
});

test('清空记忆排在已提交的修改之后，保留引擎和区域，重新开启不会复用旧授权', async () => {
  const [first, , , , , after] = await Promise.all([
    site.setMemoryDays(origin, 7), site.setSiteEngine(origin, { mode: 'local' }),
    site.writeSite(origin, 'exclude', 'aside'), site.setMemoryDays(other, 30),
    site.revokeAllMemory(), site.readSite(origin)
  ]);
  assert.equal(after.days, 0);
  assert.notEqual(after.memoryRevision, first.memoryRevision);
  assert.deepEqual(after.policy, { mode: 'local' });
  assert.deepEqual(after.exclude, ['aside']);
  assert.deepEqual(await site.readPolicy(other), defaults);
  assert.notEqual((await site.setMemoryDays(origin, 7)).memoryRevision, first.memoryRevision);
  await site.writeSite(origin, 'reset');
  await site.setMemoryDays(origin, 0);
  await site.setSiteEngine(origin, { mode: 'inherit' });
  const key = 'byok.sitePolicy.' + origin;
  assert.equal((await chrome.storage.local.get(key))[key], undefined);
});

test('仅本机关闭联网词典和语境，继承全局保持用户偏好', () => {
  const global = settings.normalizeSettings({
    provider: 'bing', targetLang: 'fr', mode: 'hover', onlineDictionary: true, remoteContext: true
  });
  const local = settings.resolveSiteEngine(global, { mode: 'local' });
  assert.deepEqual(local, {
    ...global, provider: 'local', model: 'chrome-builtin', baseUrl: '', onlineDictionary: false, remoteContext: false
  });
  assert.equal(global.provider, 'bing');
  assert.equal(global.onlineDictionary, true);
  assert.deepEqual(settings.resolveSiteEngine(global, { mode: 'inherit' }), global);
});

test('绑定快照不随全局引擎或模型切换，同一服务改路径或端口后暂停', () => {
  const global = settings.normalizeSettings({ provider: 'bing', mode: 'hover' });
  const expected = { ...global, provider: 'custom', baseUrl: 'https://relay.example:8443/v2', model: 'translator' };
  assert.deepEqual(settings.resolveSiteEngine(global, bound), expected);
  assert.deepEqual(settings.resolveSiteEngine({ ...expected, model: 'other' }, bound), expected);
  for (const baseUrl of ['https://relay.example:8443/v3', 'https://relay.example/v2']) {
    assert.equal(settings.resolveSiteEngine({ ...expected, baseUrl }, bound), null);
  }
});

test('必需的腾讯 URL 发送授权被撤销后，旧绑定不能继续使用', () => {
  const tencent = {
    mode: 'bound', provider: 'tencent',
    baseUrl: 'https://wxapp.translator.qq.com/api/translate', model: 'standard'
  };
  const global = settings.normalizeSettings({ provider: 'bing', tencentUrlText: true });
  assert.equal(settings.resolveSiteEngine(global, tencent).provider, 'tencent');
  assert.equal(settings.resolveSiteEngine({ ...global, tencentUrlText: false }, tencent), null);
  assert.equal(settings.resolveSiteEngine(null, bound), null);
});

test('损坏的站点数据不得启用记忆或静默恢复全局外发，可重新选择本机', async () => {
  const key = 'byok.sitePolicy.' + origin;
  await chrome.storage.local.set({ [key]: { days: 7, memoryRevision: '', policy: { mode: 'broken' } } });
  const saved = await site.readPolicy(origin);
  assert.equal(saved.days, 0);
  assert.equal(settings.resolveSiteEngine({ provider: 'bing' }, saved.policy), null);
  await site.setSiteEngine(origin, { mode: 'local' });
  assert.deepEqual(await site.readPolicy(origin), { ...defaults, policy: { mode: 'local' } });
  await site.setSiteEngine(origin, { mode: 'inherit' });
});

test('无效绑定不回落到默认引擎，也不能覆盖已有的本机限制', async () => {
  const global = settings.normalizeSettings({ provider: 'bing' });
  await site.setSiteEngine(origin, { mode: 'local' });
  for (const invalid of [
    null, {}, { mode: 'other' }, { mode: 'bound' }, { ...bound, provider: 'unknown' },
    { ...bound, provider: 'bing' }, { ...bound, model: '' }, { ...bound, model: 4 },
    { ...bound, baseUrl: '' }, { ...bound, baseUrl: 'https://user:secret@relay.example' },
    { ...bound, baseUrl: 'https://relay.example/v2?key=SECRET' }
  ]) {
    assert.equal(settings.resolveSiteEngine(global, invalid), null);
    await assert.rejects(site.setSiteEngine(origin, invalid));
  }
  assert.deepEqual((await site.readPolicy(origin)).policy, { mode: 'local' });
  await site.setSiteEngine(origin, { mode: 'inherit' });
});
