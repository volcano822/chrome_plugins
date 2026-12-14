/* 临时 Chrome 加载真实设置页。所有资源由本地文件提供，存储和后台消息使用替身。 */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { getProvider, PROVIDERS } from '../lib/providers.js';
import { normalizeSettings } from '../lib/settings.js';
import { withBrowser } from './ui-browser.mjs';

function install(settings) {
  const empty = () => ({revision:'', enabled:true, entries:[]});
  window.library = empty();
  window.calls = [];
  window.errors = [];
  window.id = name => document.getElementById(name);
  window.fill = (source,target) => {
    id('termSource').value = source;
    id('termTarget').value = target;
    id('termSubmit').click();
  };
  window.search = text => {
    id('termSearch').value = text;
    id('termSearch').dispatchEvent(new Event('input'));
  };
  window.group = value => {
    id('termGroup').value = value;
    id('termGroup').dispatchEvent(new Event('change'));
  };
  window.preset = name => document.querySelector('input[data-preset="' + name + '"]');
  window.selected = () => [...document.querySelectorAll('input[data-preset]:checked')].map(box => box.dataset.preset);
  window.customize = () => document.querySelector('#termList [data-action=customize]').click();
  window.importFile = (name,text) => {
    const data = new DataTransfer();
    data.items.add(new File([text],name));
    id('termFile').files = data.files;
    id('termFile').dispatchEvent(new Event('change'));
  };
  window.writes = () => calls.filter(msg => msg.type === 'byok:save-glossary').length;
  window.alert = () => { throw Error('Unexpected alert'); };
  window.confirm = message => {
    window.lastConfirm = message;
    return !window.cancel;
  };
  addEventListener('error', e => errors.push(e.message));
  addEventListener('unhandledrejection', e => errors.push(String(e.reason)));
  window.chrome ||= {};
  const listeners = [];
  chrome.storage = { local: { onChanged: { addListener(fn){ listeners.push(fn); } } } };
  window.changed = value => {
    window.library = value || empty();
    listeners.forEach(fn => fn({'byok.glossary':{newValue: structuredClone(value)}}));
  };
  chrome.runtime = {
    getManifest: () => ({version: '1.0.0'}),
    sendMessage(msg, done) {
      calls.push(structuredClone(msg));
      if (msg.type === 'byok:get-state') return done(structuredClone(settings));
      if (msg.type === 'byok:clear-all') { changed(); return done({ok:true}); }
      if (msg.type === 'byok:get-glossary') return done({ok:true,glossary:structuredClone(library)});
      if (msg.type !== 'byok:save-glossary') throw Error(msg.type);
      if (window.fail) return done({ok:false,error:'写入失败'});
      if (msg.glossary.revision !== library.revision) return done({ok:false,code:'GLOSSARY_CONFLICT',error:'术语库已更新'});
      changed({...msg.glossary, revision:String(calls.length)});
      const result = {ok:true, glossary:structuredClone(library)};
      if (window.defer) window.reply = () => done(result);
      else done(result);
    }
  };
}

await withBrowser('glossary-ui-test', async ({send, handlers, evaluate, until}) => {
  const origin='https://glossary.invalid';
  const state = {
    ok:true, settings:normalizeSettings({provider:'deepseek',targetLang:'ja'}),
    provider:getProvider('deepseek'), providers:PROVIDERS, keys:{hasKey:false}, rules:{}
  };
  const denied = [];
  handlers.set('Fetch.requestPaused', ({requestId,request})=>{
    const url=new URL(request.url);
    const match=/^\/(?:lib\/)?[\w-]+\.(html|js|css)$/.exec(url.pathname);
    const file=new URL('..'+url.pathname,import.meta.url);
    const ok=url.origin===origin && match && existsSync(file);
    if (!ok && url.pathname!=='/favicon.ico') denied.push(url.href);
    const mime={html:'text/html',js:'text/javascript',css:'text/css'};
    void send('Fetch.fulfillRequest',{requestId,responseCode:ok?200:404,
      responseHeaders:[{name:'Content-Type',value:(ok?mime[match[1]]:'text/plain')+'; charset=utf-8'}],
      body:ok?readFileSync(file).toString('base64'):''});
  });
  await send('Page.enable');
  await send('Fetch.enable');
  await send('Page.addScriptToEvaluateOnNewDocument',{source:'('+install+')('+JSON.stringify(state)+')'});
  await send('Page.navigate',{url:origin+'/options.html#glossary'});
  await until("document.readyState==='complete' && !!window.id && id('provider')?.value==='deepseek'");
  assert.ok(await evaluate("!!id('glossary') && !!document.querySelector('a[href=\"#glossary\"]')"),'设置页应有术语库分区');
  await until("id('termLang').value==='ja' && !id('termSubmit').matches(':disabled')");
  await until("id('glossary').getBoundingClientRect().top<160");
  // 兼容没有 presets 字段的旧词表。浏览内置词时不写入个人列表。
  assert.deepEqual(await evaluate('selected()'),['ai','dev']);
  assert.equal(await evaluate("calls.some(m=>m.type==='byok:save-glossary')"),false);
  await evaluate("id('baseUrl').value='https://'; id('apiKey').value='DRAFT_KEY'; id('termSource').value='draft'; preset('finance').click()");
  await until("library.presets?.includes('finance')");
  assert.equal(await evaluate('library.entries.length'),0);
  await evaluate("window.fail=true; preset('dev').click()");
  await until("preset('dev').checked && id('termStatus').classList.contains('err')");
  assert.equal(await evaluate("id('termSource').value"),'draft');
  await evaluate("window.fail=false; changed({...library,presets:[],revision:'from-other-page'}); group('dev'); search('PULL REQUEST')");
  assert.deepEqual(await evaluate('selected()'),[]);
  assert.ok(await evaluate("id('termList').innerText.includes('合并请求') && id('termList').innerText.includes('停用')"));
  await evaluate("group('ai')");
  assert.ok(await evaluate("!id('termList').innerText.includes('合并请求')"));
  await evaluate("group('dev'); preset('dev').click()");
  await until("library.presets?.includes('dev') && !preset('dev').matches(':disabled')");
  await evaluate("window.cancel=true; customize()");
  assert.equal(await evaluate("id('termSource').value"),'draft');
  await evaluate("window.cancel=false; customize()");
  assert.deepEqual(await evaluate("[id('termLang').value,id('termSource').value,id('termTarget').value]"),['zh-CN','pull request','合并请求']);
  assert.equal(await evaluate('library.entries.length'),0);
  await evaluate("id('termSubmit').click()");
  await until('library.entries.length===1');
  assert.deepEqual(await evaluate('library.entries[0]'),{source:'pull request',target:'合并请求',targetLang:'zh-CN'});
  await evaluate("fill('PULL REQUEST','重复')");
  await until("id('termStatus').classList.contains('err')");
  assert.equal(await evaluate('library.entries.length'),1);
  await evaluate("id('termLang').value='ja'; fill('pull request','プルリクエスト')");
  await until('library.entries.length===2');
  await evaluate("search('合并'); document.querySelector('#termList [data-action=edit]').click(); fill('pull request','拉取请求')");
  await until("library.entries.some(v=>v.target==='拉取请求')");
  assert.ok(await evaluate("library.entries.some(v=>v.targetLang==='ja')"));
  await evaluate("group('dev'); search('合并请求')");
  assert.equal(await evaluate("id('termList').querySelector('.term-replaced')?.textContent"),'合并请求');
  await evaluate("customize()");
  assert.equal(await evaluate("id('termTarget').value"),'拉取请求');
  await evaluate("id('termCancel').click(); group('')");
  await evaluate("search('拉取'); window.cancel=true; document.querySelector('#termList [data-action=delete]').click()");
  assert.equal(await evaluate("library.entries.length"),2);
  assert.match(await evaluate("lastConfirm"),/合并请求/);
  await evaluate("window.cancel=false; document.querySelector('#termList [data-action=delete]').click()");
  await until('library.entries.length===1');
  await evaluate("search('合并请求'); customize()");
  assert.equal(await evaluate("id('termTarget').value"),'合并请求');
  await evaluate("id('termCancel').click()");
  await evaluate("search(''); id('termLang').value='zh-CN'; id('termBatchMode').click(); id('termBatch').value='agent\\t智能体\\n无分隔符'; id('termSubmit').click()");
  await until("id('termStatus').classList.contains('err')");
  assert.equal(await evaluate('library.entries.length'),1,'格式错误不得部分写入');
  await evaluate("id('termBatch').value='agent\\t智能体\\r\\nworkflow\\t工作流'; id('termSubmit').click()");
  await until('library.entries.length===3');
  assert.deepEqual(await evaluate("library.entries.filter(t=>t.targetLang==='zh-CN').map(t=>t.target).sort()"),['工作流','智能体']);
  await evaluate("window.fail=true; id('termEnabled').click()");
  await until("id('termEnabled').checked && id('termStatus').classList.contains('err')");
  await evaluate("window.fail=false; id('termEnabled').click()");
  await until("!library.enabled && !id('termEnabled').matches(':disabled')");
  assert.deepEqual(await evaluate("library.presets"),['dev']);
  assert.ok(await evaluate("preset('dev').matches(':disabled')"));
  await evaluate("id('termEnabled').click()");
  await until("library.enabled && !preset('dev').matches(':disabled')");
  assert.deepEqual(await evaluate('selected()'),['dev']);
  assert.equal(await evaluate("calls.some(m=>m.type==='byok:save-settings'||JSON.stringify(m).includes('DRAFT_KEY'))"),false);
  assert.equal(await evaluate("id('apiKey').value"),'DRAFT_KEY');
  await evaluate(`
    URL.createObjectURL = blob => { blob.text().then(text=>window.downloaded=text); return 'blob:test'; };
    HTMLAnchorElement.prototype.click = function(){ window.downloadName=this.download; };
    id('exportBtn').click();
  `);
  await until("!!window.downloaded");
  assert.doesNotMatch(await evaluate("downloaded"), /pull request|智能体|DRAFT_KEY/);
  await evaluate("id('termSource').value='draft'; id('termBatchMode').click(); id('termBatchMode').click()");
  assert.equal(await evaluate("id('termSource').value"),'draft','切换录入方式应保留尚未提交的草稿');
  await evaluate("if(!id('termBatch').closest('[hidden]')) id('termBatchMode').click(); library.revision='elsewhere'; library.entries.push({source:'other',target:'其他',targetLang:'zh-CN'}); fill('stale','过期')");
  await until("id('termList').innerText.includes('其他') && id('termStatus').classList.contains('err')");
  assert.ok(await evaluate("!library.entries.some(t=>t.source==='stale')"));
  await evaluate("fill('<img src=x>','<script>not markup</script>')");
  await until("id('termList').innerText.includes('not markup')");
  assert.equal(await evaluate("id('termList').querySelector('img,script')===null"),true);
  await send('Emulation.setDeviceMetricsOverride',{width:320,height:760,deviceScaleFactor:1,mobile:false});
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'}]});
  await evaluate("fill('A'.repeat(80),'B'.repeat(160))");
  await until("library.entries.some(t=>t.source.length===80)");
  assert.ok(await evaluate("id('glossary').scrollWidth<=id('glossary').clientWidth && id('termList').scrollWidth<=id('termList').clientWidth"));

  // 本站词与全局词同名同译。来自另一页的同步不能让编辑目标变成全局词。
  await evaluate("window.site='https://docs.example:8000'; window.localTerm={source:'agent',target:'智能体',targetLang:'zh-CN',origin:site}");
  await evaluate("changed({...library,entries:[...library.entries,localTerm],revision:'site'}); group('custom'); search('docs.example')");
  assert.match(await evaluate("id('termList').innerText"), /https:\/\/docs.example:8000/);
  await evaluate("document.querySelector('#termList [data-action=edit]').click(); changed({...library,revision:'refresh'})");
  assert.equal(await evaluate("id('termOrigin').value"),'https://docs.example:8000');
  await evaluate("fill('agent','本站译法')");
  await until("library.entries.some(t=>t.target==='本站译法' && t.origin===site)");
  assert.equal(await evaluate("library.entries.find(t=>t.source==='agent'&&!t.origin).target"),'智能体');
  await evaluate("search('本站译法'); document.querySelector('#termList [data-action=edit]').click(); window.cancel=true; id('termOrigin').value=''; fill('new','不能改为全局')");
  assert.match(await evaluate('lastConfirm'),/全局/);
  assert.ok(await evaluate("!library.entries.some(t=>t.source==='new')"));
  await evaluate("window.cancel=false; id('termCancel').click(); search('')");
  await evaluate("id('termOrigin').value='https://docs.example:8001'; id('termBatchMode').click(); id('termBatch').value='agent\\t另一个站点'; id('termSubmit').click()");
  await until("library.entries.some(t=>t.target==='另一个站点'&&t.origin==='https://docs.example:8001')");

  // 术语导出只包含自定义词条。普通设置导出、引擎草稿和未保存的术语互不干扰。
  await evaluate("id('termSource').value='DRAFT_SOURCE'");
  for (const format of ['csv','tsv','json']) {
    await evaluate("window.downloaded=''; id('termFormat').value='"+format+"'; id('termExport').click()");
    await until('!!downloaded');
    assert.ok(await evaluate("downloadName.endsWith('."+format+"')"));
    assert.match(await evaluate('downloaded'),/https:\/\/docs.example:8000/);
    assert.doesNotMatch(await evaluate('downloaded'), /合并请求|DRAFT_KEY|DRAFT_SOURCE|deepseek|revision/);
    if (format==='json') assert.deepEqual(JSON.parse(await evaluate('downloaded')),await evaluate('library.entries'));
  }
  await evaluate("window.downloaded=''; id('exportBtn').click()");
  await until('!!downloaded');
  assert.doesNotMatch(await evaluate('downloaded'), /docs.example|本站译法|DRAFT_KEY/);

  // 错误文件、取消导入和预览时的并发修改均不能写入。只有确认才一次合并全部选择的词条。
  const before = await evaluate('[library.revision,writes()]');
  await evaluate("importFile('bad.csv','source,target,targetLang,origin\\nadded,看不到,zh-CN,\\nbad,坏行,zh-CN,https://docs.example/path')");
  await until("id('termStatus').classList.contains('err')");
  assert.deepEqual(await evaluate('[library.revision,writes()]'),before);
  assert.ok(await evaluate("!id('termPreview').open"));
  await evaluate("window.csv='source,target,targetLang,origin\\nAGENT,改译,zh-CN,'+site+'\\nadded,<img src=x>,zh-CN,'; importFile('terms.CSV',csv)");
  await until("id('termPreview').open");
  assert.match(await evaluate("id('termPreview').innerText"),/2 条.*新增 1 条.*冲突 1 条/);
  assert.ok(await evaluate("['本站译法','改译',site,'<img src=x>'].every(text=>id('termPreview').innerText.includes(text))"));
  assert.ok(await evaluate("!id('termPreview').querySelector('img') && id('termPreview').scrollWidth<=id('termPreview').clientWidth"));
  assert.ok(await evaluate("!id('termOverwrite').checked"));
  await evaluate("id('termImportCancel').click()");
  assert.deepEqual(await evaluate('[library.revision,writes()]'),before);
  await evaluate("importFile('terms.csv',csv)");
  await until("id('termPreview').open");
  await evaluate("changed({...library,revision:'another-update'})");
  await until("!id('termPreview').open");
  assert.equal(await evaluate('writes()'),before[1]);
  await evaluate("importFile('terms.csv',csv)");
  await until("id('termPreview').open");
  await evaluate("id('termImportConfirm').click()");
  await until("library.entries.some(t=>t.source==='added')");
  assert.equal(await evaluate('writes()'),before[1]+1);
  assert.equal(await evaluate("library.entries.find(t=>t.origin===site).target"),'本站译法');
  await evaluate("importFile('terms.json',JSON.stringify([{...localTerm,target:'替换'}]))");
  await until("id('termPreview').open");
  assert.ok(await evaluate("id('termImportConfirm').disabled"));
  await evaluate("id('termOverwrite').click(); id('termImportConfirm').click()");
  await until("library.entries.some(t=>t.origin===site&&t.target==='替换')");
  assert.equal(await evaluate('writes()'),before[1]+2);
  assert.ok(await evaluate("library.entries.some(t=>t.source==='agent'&&!t.origin&&t.target==='智能体')"));
  await evaluate("importFile('terms.tsv','another\\t新增词\\tzh-CN\\t')");
  await until("id('termPreview').open");
  await evaluate("id('termImportConfirm').click()");
  await until("library.entries.some(t=>t.source==='another')");
  assert.equal(await evaluate("id('termSource').value"),'DRAFT_SOURCE');
  assert.equal(await evaluate("calls.some(m=>m.type==='byok:save-settings'||JSON.stringify(m).includes('DRAFT_KEY'))"),false);

  // 单个文件和词表均未满，合并后超限。失败时不能残留待导入的词条或提交写入。
  const beforeLimit = await evaluate('[library.revision,writes()]');
  await evaluate("importFile('too-many.json', JSON.stringify(Array.from({length:500},(_,i)=>({source:'added-'+i,target:'文件私有词',targetLang:'zh-CN'}))))");
  await until("id('termStatus').classList.contains('err') && id('termStatus').textContent.includes('500')");
  assert.deepEqual(await evaluate('[library.revision,writes()]'),beforeLimit);
  assert.equal(await evaluate("id('termPreview').textContent.includes('文件私有词')"),false);
  await evaluate("importFile('terms.csv',csv)");
  await until("id('termPreview').open");
  await evaluate("changed()");
  await until("!id('termPreview').open && !id('termPreviewList').childElementCount");
  assert.equal(await evaluate('writes()'),beforeLimit[1]);

  // 保存已落盘，回调晚于其他设置页的清空操作。
  await evaluate("window.defer=true; fill('late','旧值')");
  await until("typeof window.reply==='function'");
  await evaluate("changed(); reply()");
  await until("!id('termList').innerText.includes('旧值') && !id('termSubmit').matches(':disabled')");
  await evaluate("window.defer=false; fill('temporary','临时')");
  await until('library.entries.length===1');
  await evaluate("id('termSource').value='draft'; id('clearBtn').click()");
  await until("!library.entries.length && !id('termSource').value && !id('termList').innerText.includes('临时')");
  assert.deepEqual(await evaluate("selected()"),['ai','dev']);
  assert.ok(await evaluate("id('termList').textContent.includes('合并请求')"));
  assert.ok(await evaluate("id('glossary').scrollWidth<=id('glossary').clientWidth && id('termList').scrollWidth<=id('termList').clientWidth"));
  assert.deepEqual(await evaluate('errors'),[]);
  assert.deepEqual(denied,[]);
  console.log('glossary-ui-test: 1 passed, 0 failed');
});
