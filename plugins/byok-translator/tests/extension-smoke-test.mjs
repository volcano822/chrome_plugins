/* 用临时配置加载真实扩展。站点、模型均在本机，不读取已有浏览器配置。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { withBrowser } from './ui-browser.mjs';

const requests = [];
const sent = [];
let unavailable = false;
const server = createServer(async (req, res) => {
  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    let body = '';
    for await (const part of req) body += part;
    const payload = JSON.parse(JSON.parse(body).messages.at(-1).content);
    requests.push(...Object.values(payload));
    if (unavailable) {
      res.writeHead(401, {'Content-Type':'application/json'});
      res.end('{}');
      return;
    }
    const result = Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, '译文 ' + v]));
    const response = JSON.stringify({choices: [{message: {content: JSON.stringify(result)}, finish_reason: 'stop'}]});
    sent.push({body,response});
    res.writeHead(200, {'Content-Type':'application/json','X-Trace':'custom-fixture-id'});
    res.end(response);
  } else {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end(`<!doctype html><html lang="en"><main>
      <p id="plain" title="Preserved">Write to reader@example.org to request a copy of this article.</p>
      <div id="linked">Read this <a href="#details">important note</a> carefully.</div>
      <p contenteditable="plaintext-only">PRIVATE Draft should be excluded.</p>
      <p style="opacity:0">PRIVATE invisible paragraphs are omitted.</p>
    </main>
    <header><nav><div><a href="#guide">Navigation example</a></div></nav></header>
    <aside><p>Sidebar paragraph</p><p hidden>PRIVATE note</p></aside></html>`);
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
try {
  await withBrowser('extension-smoke-test', async ({send, evaluate, until, extension}) => {
    await send('Page.navigate', {url:'chrome-extension://' + extension.id + '/options.html#feedback'});
    await until("document.querySelector('#provider')?.value === 'local' && !!document.querySelector('[data-byok-feedback]')");
    const message = async (type, params = {}) => {
      const result = await evaluate('chrome.runtime.sendMessage(' + JSON.stringify({type: 'byok:' + type, ...params}) + ')');
      assert.equal(result.ok, true, type + ' ' + result.error);
      return result;
    };
    const {settings} = await message('get-state');
    assert.equal(settings.onlineDictionary, false);
    assert.equal(settings.residentAccess, false);
    assert.equal(await evaluate("chrome.permissions.contains({origins:['https://*/*','http://*/*']})"), false);
    const scriptIds = () => evaluate('chrome.scripting.getRegisteredContentScripts().then(list=>list.map(s=>s.id))');
    assert.deepEqual(await scriptIds(), []);
    const patch = {provider:'ollama', baseUrl:origin + '/v1', model:'fixture', mode:'translation', debug:true};
    await message('save-settings', {patch});
    const host = '127.0.0.1';
    await message('set-rule', {host, rule:{auto:true,origin,provider:patch.provider,baseUrl:patch.baseUrl}});
    assert.deepEqual(await scriptIds(), ['byok-auto-' + host]);
    const tab = await evaluate('chrome.tabs.create({active:true, url:' + JSON.stringify(origin + '/page') + '})');
    const inspect = `chrome.scripting.executeScript({target:{tabId:${tab.id}},func:()=>({
      count:document.querySelectorAll('.byok-tr-wrapper').length,
      source:document.querySelectorAll('.byok-tr-source').length,
      style:document.documentElement.dataset.byokStyle,
      scale:document.documentElement.dataset.byokScale,
      title:document.querySelector('#plain')?.title,
      link:document.querySelector('a')?.getBoundingClientRect().width > 0,
      linked:document.querySelector('#linked > .byok-tr-wrapper')?.textContent,
      text:document.querySelector('#plain')?.textContent
    })}).then(results=>results[0].result)`;
    await until('(' + inspect + ').then(result=>result.count===2)');
    const translated = await evaluate(inspect);
    const flip = () => evaluate(`chrome.tabs.sendMessage(${tab.id},{type:'byok:toggle-mode'})`);
    assert.equal((await flip()).stats.mode,'bilingual');
    assert.equal((await evaluate(inspect)).source,0);
    assert.equal((await flip()).stats.mode,'translation');
    assert.equal((await evaluate(inspect)).source,1);
    assert.equal((await message('get-state')).settings.mode,'translation');
    assert.ok(translated.link);
    assert.equal(translated.source, 1);
    assert.match(translated.text, /译文 .*reader@example.org/);
    assert.equal(requests.length, 2);
    assert.doesNotMatch(requests.join(' '), /PRIVATE|reader@example.org/);
    assert.match(requests.join(' '), /\{\{EMAIL_\d+\}\}/);
    const {entries} = await message('get-debug-log');
    const records = entries.filter(e=>e.module==='provider' && e.event==='exchange');
    assert.equal(records.length,sent.length);
    for(const {body,response} of sent) {
      const record = records.find(e=>e.request.body===body);
      assert.equal(record?.response?.body,response);
      assert.equal(record.response.headers['x-trace'],'custom-fixture-id');
    }
    assert.doesNotMatch(JSON.stringify(entries),/PRIVATE|reader@example.org/);
    await send('Page.navigate',{url:'chrome-extension://' + extension.id + '/options.html?logs#developer'});
    await until("!!document.querySelector('details.debug-payload')");
    await evaluate("document.querySelectorAll('details.debug-payload').forEach(d=>d.open=true)");
    await until("!!document.querySelector('.debug-payload-body')?.textContent");
    const shown=await evaluate("document.querySelector('#debugLog').textContent");
    for(const {body,response} of sent) {
      assert.ok(shown.includes(body),'设置页应显示完整请求体');
      assert.ok(shown.includes(response),'设置页应显示完整响应体');
    }
    await message('set-rule', {host,rule:{auto:false}});
    assert.deepEqual(await scriptIds(), []);
    const restored = await evaluate(inspect);
    assert.equal(restored.count, 0);
    assert.equal(restored.source, 0);
    assert.equal(restored.title, 'Preserved');
    await message('toggle', {tabId:tab.id,action:'start'});
    await until('(' + inspect + ').then(result=>result.count===2)');
    // 以第二轮翻译检查复制与导出是否只拿到了上次手动刷新的快照。
    const expected = (await message('get-debug-log')).entries.filter(e=>e.request).length;
    assert.ok(expected > records.length);
    await evaluate(`(() => {
      Object.defineProperty(navigator, 'clipboard', {value:{writeText:async text=>window.copied=text}});
      URL.createObjectURL = blob => { blob.text().then(text=>window.exported=text); return 'blob:fixture'; };
      HTMLAnchorElement.prototype.click = () => {};
      document.querySelector('#debugCopy').click();
    })()`);
    await until("!!window.copied");
    await evaluate("document.querySelector('#debugExport').click()");
    await until("!!window.exported");
    for (const text of await evaluate('[window.copied,window.exported]')) {
      assert.equal(text.split('request: POST').length-1,expected,'复制和导出必须包括最新记录');
      assert.ok(text.includes(sent.at(-1).body) && text.includes(sent.at(-1).response));
      assert.doesNotMatch(text, /PRIVATE|reader@example.org/);
    }
    await message('save-settings',{patch:{debug:false}});
    await until("!document.querySelector('#debugMode').checked && !document.querySelector('details.debug-payload')");
    assert.deepEqual((await message('get-debug-log')).entries,[]);
    const manual = {tabId:tab.id,action:'start',expectedUrl:origin+'/page',expectedProvider:patch.provider,expectedBaseUrl:patch.baseUrl};
    const before = requests.length;
    const expanded = await message('toggle',{...manual,scope:'full'});
    assert.equal(expanded.result.stats.scope,'full');
    await until('(' + inspect + ').then(result=>result.count===4)');
    assert.deepEqual(requests.slice(before).sort(),['Navigation example','Sidebar paragraph']);
    await message('save-settings',{patch:{translationStyle:'highlight',translationScale:115}});
    const styled = await evaluate(inspect);
    assert.equal(styled.style,'highlight');
    assert.equal(styled.scale,'115');
    await new Promise(resolve=>setTimeout(resolve,360));
    assert.equal((await evaluate(inspect)).linked,'译文 Read this important note carefully.');
    const point = await message('toggle',{...manual,scope:'point'});
    assert.equal(point.result.stats.scope,'point');
    await new Promise(resolve=>setTimeout(resolve,550));
    assert.equal((await evaluate(inspect)).count,0);
    assert.equal(requests.length,before+2);
    for (const mismatch of [{expectedUrl:origin+'/private'},{expectedProvider:'bing'},{expectedBaseUrl:origin+'/other'}]) {
      const msg={type:'byok:toggle',...manual,scope:'full',...mismatch};
      assert.equal((await evaluate('chrome.runtime.sendMessage(' + JSON.stringify(msg) + ')')).code,'PRIVACY_CHANGED');
    }
    assert.equal((await message('get-state')).settings.scope,undefined);
    const restarted = await message('toggle',{...manual,scope:'full',targetLang:'ja'});
    assert.equal(restarted.result.stats.targetLang,'ja');
    await until('(' + inspect + ').then(result=>result.count===4)');
    assert.equal((await evaluate(inspect)).linked,'译文 Read this important note carefully.');
    assert.equal(requests.length,before+6);
    const retarget = {...manual,scope:'full',targetLang:'en',expectedRunToken:restarted.result.stats.runToken};
    assert.ok(retarget.expectedRunToken);
    const again = await message('toggle',retarget);
    assert.equal(again.result.stats.targetLang,'en');
    assert.equal(again.result.stats.skipped,4);
    assert.equal(again.result.stats.chars,0);
    await new Promise(resolve=>setTimeout(resolve,300));
    assert.equal((await evaluate(inspect)).count,0);
    assert.equal(requests.length,before+6);
    await message('toggle',{tabId:tab.id,action:'stop'});
    assert.equal((await flip()).stats.active,false);
    const stale = {type:'byok:toggle',...retarget,expectedRunToken:again.result.stats.runToken};
    assert.equal((await evaluate('chrome.runtime.sendMessage(' + JSON.stringify(stale) + ')')).code,'RUN_EXPIRED');
    await new Promise(resolve=>setTimeout(resolve,250));
    // 在真实设置页添加两条术语，一条嵌在正文中，一条完整命中侧栏。
    await send('Page.navigate',{url:'chrome-extension://' + extension.id + '/options.html#glossary'});
    await until("location.hash === '#glossary' && !location.search && document.readyState === 'complete' && document.querySelector('#termSubmit:enabled') !== null");
    for (const [source,target] of [['important note','特别提示'],['Sidebar paragraph','侧栏内容']]) {
      await evaluate(`(() => {
        document.getElementById('termLang').value='zh-CN';
        document.getElementById('termSource').value=${JSON.stringify(source)};
        document.getElementById('termTarget').value=${JSON.stringify(target)};
        document.getElementById('termSubmit').click();
      })()`);
      await until(`document.getElementById('termList').textContent.includes(${JSON.stringify(target)}) && !document.getElementById('termSubmit').matches(':disabled')`);
    }
    assert.equal((await message('get-glossary')).glossary.entries.length,2);
    await message('toggle',{...manual,scope:'full',targetLang:'zh-CN'});
    await until('(' + inspect + ').then(result=>result.count===4)');
    assert.equal((await evaluate(inspect)).linked,'译文 Read this 特别提示 carefully.');
    const sidebar = await evaluate(`chrome.scripting.executeScript({target:{tabId:${tab.id}},func:()=>
      document.querySelector('aside .byok-tr-wrapper')?.textContent}).then(r=>r[0].result)`);
    assert.equal(sidebar,'侧栏内容');
    const last = requests.slice(before+6);
    assert.equal(last.length,3);
    assert.match(last.join(' '),/Read this \{\{TERM_1\}\} carefully/);
    assert.doesNotMatch(last.join(' '),/important note|特别提示|Sidebar paragraph|侧栏内容/);
    // 同批外部请求失败时，保留已经在本机得到的侧栏译文。
    await message('toggle',{tabId:tab.id,action:'stop'});
    unavailable = true;
    await message('toggle',{...manual,scope:'full',targetLang:'zh-CN'});
    await until('(' + inspect + ').then(result=>result.count===1)');
    assert.equal((await evaluate(inspect)).linked,undefined);
    assert.equal(await evaluate(`chrome.scripting.executeScript({target:{tabId:${tab.id}},func:()=>
      document.querySelector('aside .byok-tr-wrapper')?.textContent}).then(r=>r[0].result)`),'侧栏内容');
    await message('clear-all');
    assert.deepEqual((await message('get-glossary')).glossary.entries,[]);
    assert.equal((await evaluate(inspect)).count, 0);
    assert.equal((await evaluate(inspect)).style,undefined);
    assert.equal(requests.length,before+12);
    assert.doesNotMatch(requests.slice(before+6).join(' '),/important note|特别提示|Sidebar paragraph|侧栏内容/);
    assert.doesNotMatch(requests.join(' '), /PRIVATE|reader@example.org/);
    assert.equal((await message('get-state')).settings.provider, 'local');
    // 清空个人数据后，直接使用扩展自带的词表。无需导入或启动 Chrome 模型。
    const book = (await message('get-glossary')).glossary;
    assert.deepEqual(book.presets,['ai','dev']);
    const baseline = requests.length;
    const setPage = texts => evaluate(`chrome.scripting.executeScript({target:{tabId:${tab.id}},func:values=>{
      const main = document.createElement('main');
      for (const value of values) {
        const p = document.createElement('p');
        p.textContent = value;
        main.append(p);
      }
      document.body.replaceChildren(main);
    },args:[${JSON.stringify(texts)}]})`);
    const translations = `chrome.scripting.executeScript({target:{tabId:${tab.id}},func:()=>
      [...document.querySelectorAll('.byok-tr-wrapper')].map(el=>el.textContent)}).then(r=>r[0].result)`;
    const start = async (expected = 2) => {
      await message('toggle',{tabId:tab.id,action:'start',targetLang:'zh-CN'});
      await until('(' + translations + ').then(lines=>lines.length===' + expected + ')');
      return evaluate(translations);
    };
    await setPage(['Pull request','Context window']);
    assert.deepEqual(await start(),['合并请求','上下文窗口']);
    assert.equal(requests.length,baseline);
    await message('toggle',{tabId:tab.id,action:'stop'});

    // 无 main 的文章列表，六段都能直接命中本机词表。
    await evaluate(`chrome.scripting.executeScript({target:{tabId:${tab.id}},func:()=>{
      const grid = document.createElement('div');
      grid.style.display = 'flex';
      for (const [title, summary] of [['Pull request','Context window'],['Machine learning','Code review'],['AI agent','Model inference']]) {
        const card = document.createElement('article');
        card.dataset.testid = 'post-preview';
        const link = document.createElement('a');
        link.href = '#story';
        link.append(document.createElement('h2'),document.createElement('h3'));
        link.firstChild.textContent = title;
        link.lastChild.textContent = summary;
        card.append(link);
        grid.append(card);
      }
      document.body.replaceChildren(grid);
    }})`);
    assert.deepEqual(await start(6),['合并请求','上下文窗口','机器学习','代码审查','智能体','模型推理']);
    assert.equal(requests.length,baseline);
    await message('toggle',{tabId:tab.id,action:'stop'});

    // 在实际设置页切换分组，确认关闭的组不再替换，开启的组不会随请求发送。
    for (const [id, checked] of [['dev',false],['finance',true]]) {
      const input = `document.querySelector('input[data-preset="${id}"]')`;
      await until(input + '?.matches(":enabled")');
      await evaluate(input + '.click()');
      await until(input + '.matches(":enabled") && ' + input + '.checked===' + checked);
    }
    const updated = (await message('get-glossary')).glossary;
    assert.deepEqual(updated.entries,[]);
    assert.deepEqual(updated.presets,['ai','finance']);
    unavailable = false;
    await message('save-settings',{patch:{...patch,debug:false}});
    await setPage(['Pull request','Compare free cash flow and context window.']);
    assert.deepEqual(await start(),['译文 Pull request','译文 Compare 自由现金流 and 上下文窗口.']);
    assert.deepEqual(requests.slice(baseline).sort(),['Compare {{TERM_1}} and {{TERM_2}}.','Pull request']);
    await message('toggle',{tabId:tab.id,action:'stop'});

    // 用真实扩展和本地模拟服务核对产品页实际发出的文字。
    const product = readFileSync(new URL('fixtures/product-landing.html',import.meta.url),'utf8');
    const offset = requests.length;
    await evaluate(`chrome.scripting.executeScript({target:{tabId:${tab.id}},func:html=>{
      document.documentElement.lang='zh-CN';
      document.body.innerHTML=html;
      document.querySelector('#transient').hidden=true;
      window.scrollTo(0,0);
    },args:[${JSON.stringify(product)}]})`);
    await message('toggle',{tabId:tab.id,action:'start',targetLang:'en'});
    await until('(' + inspect + ').then(result=>result.count===5)');
    assert.deepEqual(requests.slice(offset).sort(),[
      '腾讯云小程序解决方案',
      '为小程序提供从 AI Coding、Agent 能力、后端云资源到开发模型的一站式解决方案。',
      '云开发 CloudBase：AI-Native 的小程序开发平台',
      '云开发 CloudBase',
      '为小程序开发和运行而设计，提供身份认证、数据库、云函数与容器和文件存储等能力。'
    ].sort());
    await message('toggle',{tabId:tab.id,action:'stop'});
    // 真实加载的扩展与网页各用一个 CDP 会话，点击封闭 Shadow DOM 中的确认按钮。
    const {targetId} = (await send('Target.getTargets')).targetInfos.find(t=>t.url===manual.expectedUrl);
    const {sessionId} = await send('Target.attachToTarget',{targetId,flatten:true});
    const web = (method, params) => send(method,params,sessionId);
    await web('Page.bringToFront');
    await web('Emulation.setDeviceMetricsOverride',{width:1050,height:900,deviceScaleFactor:1,mobile:false});
    await web('Runtime.evaluate',{expression:`
      document.documentElement.lang='en';
      document.body.innerHTML='<main style="padding-top:260px"><p>Outside region</p></main>' +
        '<aside><section class="post-body" style="padding:30px"><p>Chosen</p><p>Also chosen</p>' +
        '<form><p>PRIVATE Form</p></form><pre>PRIVATE code</pre><p contenteditable>PRIVATE draft</p>' +
        '<p hidden>PRIVATE hidden</p><p translate="no">PRIVATE opt out</p></section></aside>';
      window.scrollTo(0,0);
    `});
    async function clickNode(attribute, value, modifiers=0) {
      const {root} = await web('DOM.getDocument',{depth:-1,pierce:true});
      const queue=[root];
      while(queue.length) {
        const node=queue.shift();
        if (node.attributes?.some((a,i)=>i%2===0 && a===attribute && node.attributes[i+1]===value)) {
          assert.ok(!node.attributes.includes('hidden'),value+' 不应隐藏 '+JSON.stringify(node.attributes));
          const {model:{content}} = await web('DOM.getBoxModel',{nodeId:node.nodeId});
          const x=value==='post-body'?content[0]-10:(content[0]+content[4])/2, y=(content[1]+content[5])/2;
          if (value==='post-body') {
            const {result} = await web('Runtime.evaluate',{expression:'document.elementFromPoint('+x+','+y+')?.className'});
            assert.equal(result.value,value,JSON.stringify({x,y,content,actual:result.value}));
          }
          for (const type of ['mousePressed','mouseReleased']) {
            await web('Input.dispatchMouseEvent',{type,x,y,modifiers,button:'left',buttons:type==='mousePressed'?1:0,clickCount:1});
          }
          return;
        }
        queue.push(...node.children||[],...node.shadowRoots||[]);
      }
      assert.fail('未找到 ' + value);
    }
    const regionStart = requests.length;
    const pick = async action => {
      await message('pick-region',{...manual,targetLang:'zh-CN'});
      await clickNode('class','post-body');
      await clickNode('data-action',action);
    };
    await pick('include');
    await until('(' + translations + ').then(lines=>lines.length===2)');
    assert.deepEqual(requests.slice(regionStart),['Chosen','Also chosen']);
    assert.equal((await message('get-reading',manual)).include,true);
    assert.deepEqual(await scriptIds(),[],'保存范围不注册自动翻译');
    await message('toggle',{tabId:tab.id,action:'stop'});
    assert.equal((await start()).length,2);
    await pick('exclude');
    await until('(' + translations + ').then(lines=>!lines.length)');
    await until("chrome.runtime.sendMessage("+JSON.stringify({...manual,type:'byok:get-reading'})+").then(s=>s.excludes===1)");
    const afterExclusion = requests.length;
    await message('toggle',{...manual,scope:'full'});
    await until('(' + translations + ').then(lines=>lines.length===1)');
    assert.deepEqual(requests.slice(afterExclusion),['Outside region']);
    await message('reset-regions',manual);
    assert.deepEqual(await evaluate(translations),[]);
    assert.equal((await message('get-reading',manual)).excludes,0);
    // 临时 Chrome 中加载真实扩展。只有确认精译后才可把这一段发给本机模拟服务。
    await web('Runtime.evaluate',{expression:`
      document.body.innerHTML='<main style="padding:120px"><p>Translate <code>PRIVATE()</code> today</p>' +
        '<p>Other paragraph</p></main>';
      window.scrollTo(0,0);
    `});
    await start();
    const beforePrecision=requests.length;
    const field = name => `chrome.scripting.executeScript({target:{tabId:${tab.id}},func:()=>{
      const host=document.getElementById('byok-selection-host');
      const root=host && chrome.dom.openOrClosedShadowRoot(host);
      const el=root?.querySelector('[data-${name}]');
      return el && !el.hidden && !el.disabled ? el.textContent : '';
    }}).then(r=>r[0].result)`;
    const firstId = (await web('Runtime.evaluate',{expression:"document.querySelector('p').dataset.byokId"})).result.value;
    await clickNode('data-byok-for',firstId,1);
    await until(field('precision')+".then(value=>value==='确认精译')").catch(async error=>{
      console.error('预览状态',await evaluate(field('status')),await evaluate(field('current-translation')));
      throw error;
    });
    assert.match(await evaluate(field('preview')),/Translate ⟦1⟧ today/);
    assert.match(await evaluate(field('current-translation')),/PRIVATE\(\)/);
    assert.equal(requests.length,beforePrecision);
    await clickNode('data-precision','');
    await until(field('trans')+".then(value=>value.includes('PRIVATE()'))");
    assert.deepEqual(requests.slice(beforePrecision),['Translate ⟦1⟧ today']);
    await clickNode('data-include-context','');
    await until(field('precision')+".then(value=>value==='含邻段精译')");
    assert.match(await evaluate(field('preview')),/下段.*Other paragraph/);
    assert.equal(requests.length,beforePrecision+1);
    await clickNode('data-precision','');
    await until(field('precision')+".then(value=>value==='重新预览')");
    assert.deepEqual(requests.slice(beforePrecision+1),['Translate ⟦1⟧ today',{before:'',after:'Other paragraph'}]);
    assert.equal((await message('get-state')).settings.provider,'ollama');
    await clickNode('data-close','');
    await message('toggle',{tabId:tab.id,action:'stop'});
    assert.doesNotMatch(requests.join(' '),/PRIVATE/);
    // 数字和链接保护不能把可识别的个人信息切碎，导致后一层脱敏漏掉一部分。
    await message('save-settings',{patch:{debug:true}});
    await setPage(['My number is 139 1234-5678','Contact alice@www.site.org now.',
      'Open path:/Users/Alice/private/config.json','Test token=a:1234']);
    const privacyStart=requests.length;
    const restoredPage=await start(4);
    assert.deepEqual(requests.slice(privacyStart).sort(),[
      'Contact {{EMAIL_1}} now.', 'My number is {{PHONE_1}}', 'Open path:⟦1⟧', 'Test token={{SECRET_1}}'
    ]);
    assert.doesNotMatch(JSON.stringify((await message('get-debug-log')).entries),/1234-5678|alice@|\/Users\/Alice|a:1234/);
    assert.match(restoredPage.join(' '),/token=a:1234/);
    assert.match(restoredPage.join(' '),/139 1234-5678/);
    assert.match(restoredPage.join(' '),/alice@www.site.org/);
    assert.match(restoredPage.join(' '),/\/Users\/Alice\/private\/config.json/);
    await message('toggle',{tabId:tab.id,action:'stop'});
    await message('clear-all');
    assert.deepEqual((await message('get-glossary')).glossary,book);
    // 两个设置页同时打开。第二页改回本地后，第一页的普通偏好不能切回远程。
    await message('save-settings',{patch:{provider:'deepseek'}});
    await send('Page.navigate',{url:'chrome-extension://' + extension.id + '/options.html?first'});
    await until("location.search==='?first' && document.querySelector('#provider')?.value==='deepseek'");
    const second=await evaluate("chrome.tabs.create({url:chrome.runtime.getURL('options.html?second'),active:false}).then(t=>t.id)");
    const other="chrome.extension.getViews({tabId:"+second+"})[0]?.document";
    await until(other+"?.querySelector('#provider')?.value==='deepseek'");
    await evaluate(`(() => {
      const doc=${other};
      for (const [id,value] of [['provider','local'],['targetLang','en'],['concurrency','3']]) {
        const input=doc.getElementById(id);
        input.value=value;
        input.dispatchEvent(new Event('change'));
      }
    })()`);
    const stored="chrome.storage.local.get('byok.settings').then(s=>s['byok.settings'])";
    await until(stored+".then(s=>s.provider==='local' && s.targetLang==='en' && s.concurrency===3)");
    await until("document.getElementById('testResult').textContent.includes('其他设置页')");
    assert.doesNotMatch(await evaluate(other+".getElementById('testResult').textContent"),/其他设置页/);
    await evaluate(`(() => {
      document.getElementById('floatingBall').click();
      for (const [id,value] of [['pageCharBudget','10000'],['maxChars','1100'],['mode','hover']]) {
        const input=document.getElementById(id);
        input.value=value;
        input.dispatchEvent(new Event('change'));
      }
    })()`);
    await until(stored+".then(s=>!s.floatingBall && s.pageCharBudget===10000 && s.maxCharsPerRequest===1100 && s.mode==='hover')");
    const saved=(await message('get-state')).settings;
    assert.equal(saved.provider,'local');
    assert.equal(saved.targetLang,'en');
    assert.equal(saved.concurrency,3);
    await evaluate("const model=document.querySelector('#model');model.value='stale';model.dispatchEvent(new Event('input'))");
    await until("document.getElementById('keyHint').textContent.includes('刷新')");
    assert.equal((await message('get-state')).settings.provider,'local');
    console.log('extension-smoke-test: 1 passed, 0 failed');
  }, {extensionDir:fileURLToPath(new URL('..',import.meta.url))});
} finally {
  server.close();
  server.closeAllConnections();
}
