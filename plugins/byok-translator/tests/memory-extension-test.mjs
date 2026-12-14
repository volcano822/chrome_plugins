/* 用两个回环站点和同一临时配置启动两次 Chrome。实际计数以模拟服务收到的 HTTP 请求为准。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withBrowser } from './ui-browser.mjs';

const extensionDir=fileURLToPath(new URL('..',import.meta.url));
const profile=mkdtempSync(join(tmpdir(),'byok-memory-test-'));
const requests=[];
let retry=false, delayed;
const first='Read an article', second='A different paragraph';
async function serve(req,res) {
  if (req.method!=='POST') {
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
    res.end('<!doctype html><html lang="en"><main><p>'+first+'</p></main></html>');
    return;
  }
  let body='';
  for await (const chunk of req) body+=chunk;
  const payload=JSON.parse(JSON.parse(body).messages.at(-1).content);
  requests.push({path:req.url,items:Object.values(payload)});
  if (retry) {
    retry=false;
    res.writeHead(503);
    return res.end('{}');
  }
  if (delayed) await delayed;
  const result=Object.fromEntries(Object.entries(payload).map(([k,v])=>[k,v===first?'阅读文章':'另一段落']));
  res.writeHead(200,{'Content-Type':'application/json'});
  res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(result)},finish_reason:'stop'}]}));
}
const servers=[createServer(serve), createServer(serve)];
for (const server of servers) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
}
const [origin,other]=servers.map(s=>'http://127.0.0.1:'+s.address().port);
let runs=0;
const boot=async run=>withBrowser('memory-extension-test',async({send,evaluate,until,extension})=>{
  runs++;
  await send('Page.navigate',{url:'chrome-extension://'+extension.id+'/options.html'});
  await until('!!document.querySelector("#provider") && document.readyState==="complete"');
  async function message(type,params={}) {
    const reply=await evaluate('chrome.runtime.sendMessage('+JSON.stringify({type:'byok:'+type,...params})+')');
    assert.ok(reply.ok,type+' '+reply.error);
    return reply;
  }
  async function tab(site=origin) {
    const expectedUrl=site+'/page';
    const {id:tabId}=await evaluate('chrome.tabs.create({active:true,url:'+JSON.stringify(expectedUrl)+'})');
    const fields={tabId,expectedUrl};
    const exec=(fn,...args)=>evaluate('chrome.scripting.executeScript({target:{tabId:'+tabId+'},func:'+fn.toString()+',args:'+JSON.stringify(args)+'}).then(r=>r[0].result)');
    const ready=()=>until('chrome.tabs.get('+tabId+').then(t=>t.status==="complete" && t.url==='+JSON.stringify(expectedUrl)+')');
    await ready();
    const command=(type,params={})=>message(type,{...fields,...params});
    const start=async()=>command('toggle',{action:'start',targetLang:'zh-CN',
      expectedUrl:await evaluate('chrome.tabs.get('+tabId+').then(t=>t.url)')});
    const stop=()=>command('toggle',{action:'stop'});
    const stats=()=>evaluate('chrome.tabs.sendMessage('+tabId+',{type:"byok:get-stats"}).then(r=>r.stats)');
    const fill=texts=>exec(list=>{
      const root=document.querySelector('main');
      root.replaceChildren(...list.map(text=>Object.assign(document.createElement('p'),{textContent:text})));
    },texts);
    const wait=async n=>{
      try {
        await until('chrome.scripting.executeScript({target:{tabId:'+tabId+'},func:()=>document.querySelectorAll(".byok-tr-wrapper").length}).then(r=>r[0].result==='+n+')');
      } catch (error) {
        const {active,providerId,pending,rendered,failed,lastError,remoteRequests} = await stats();
        throw Error(JSON.stringify({active,providerId,pending,rendered,failed,lastError,remoteRequests}),{cause:error});
      }
      return stats();
    };
    const translate=async texts=>{
      if (texts) await fill(texts);
      await start();
      return wait(texts?.length || 1);
    };
    const reload=async()=>{
      await evaluate('chrome.tabs.reload('+tabId+')');
      await ready();
    };
    return {command,translate,stop,start,fill,wait,exec,reload,stats};
  }
  await run({tab,message,evaluate});
},{extensionDir,profile});

async function waitFor(read, accept) {
  for (let i=0;i<150;i++) {
    const result = await read();
    if (accept(result)) return result;
    await sleep(25);
  }
  assert.fail('未等到预期状态');
}

async function checkDispatch(tab, message, patch) {
  await message('save-settings',{patch:{...patch,maxCharsPerRequest:400,concurrency:1}});
  const a=await tab();
  await test('术语展开后重新分批，第二段已禁译则不发送、不扣费',async()=>{
    const start=requests.length;
    // 替换两个术语后总长度从 399 变成 402，触发后台拆包。
    const firstPart='Public '.repeat(60).slice(0,355);
    await a.fill([firstPart,'A private note about AI agent and unit test.']);
    let release;
    delayed=new Promise(resolve=>{release=resolve;});
    try {
      await a.start();
      await waitFor(()=>requests.length,n=>n>start);
      await a.exec(()=>document.querySelectorAll('p')[1].setAttribute('translate','no'));
    } finally {
      release();
      delayed=null;
    }
    const stats=await waitFor(a.stats,s=>!s.pending);
    assert.deepEqual(requests.slice(start).map(r=>r.items),[[firstPart]]);
    assert.deepEqual([stats.remoteRequests,stats.remoteChars,stats.rendered,stats.failed],[1,355,1,0]);
  });
  await a.stop();
  await test('503 后所有段落失效，不重试也不多扣额度',async()=>{
    const start=requests.length;
    retry=true;
    await a.fill([first]);
    await a.start();
    await waitFor(()=>requests.length,n=>n>start);
    await a.exec(()=>{document.querySelector('p').hidden=true;});
    const stats=await waitFor(a.stats,s=>!s.pending);
    assert.deepEqual(requests.slice(start).map(r=>r.items),[[first]]);
    assert.deepEqual([stats.remoteRequests,stats.remoteChars,stats.rendered,stats.failed],[1,first.length,0,0]);
  });
  await a.stop();
  for(const change of ['隐藏','删除','变为可编辑','改写']) {
    await test('503 后段落'+change+'，仅重试仍允许的段落',async()=>{
      const start=requests.length;
      retry=true;
      await a.fill([first,second]);
      await a.start();
      await waitFor(()=>requests.length,n=>n>start);
      await a.exec(op=>{
        const p=document.querySelector('p');
        if(op==='隐藏') p.hidden=true;
        if(op==='删除') p.remove();
        if(op==='变为可编辑') p.contentEditable='true';
        if(op==='改写') p.textContent='New text';
      },change);
      const stats=await waitFor(a.stats,s=>!s.pending && s.rendered>0);
      const next=change==='改写' ? [['New text']] : [];
      assert.deepEqual(requests.slice(start).map(r=>r.items),[[first,second],[second],...next]);
      assert.equal(stats.remoteChars,change==='改写'?65:57);
      assert.equal(stats.failed,0);
    });
    await a.stop();
  }
  await test('同页锚点不打断翻译，路由切换停止旧任务并允许重新开始',async()=>{
    const start=requests.length;
    await a.translate([first]);
    await a.exec(()=>{
      location.hash='summary';
      const p=document.createElement('p');
      p.textContent='Second section';
      document.querySelector('main').append(p);
    });
    const anchored=await waitFor(a.stats,s=>s.rendered===2 || s.failed || !s.active);
    assert.deepEqual([anchored.rendered,anchored.failed],[2,0]);
    await a.exec(()=>{
      history.pushState({},'', '/another-page');
      document.querySelector('main').innerHTML='<p>Article on a different route</p>';
    });
    await waitFor(a.stats,s=>!s.active);
    assert.equal(requests.length,start+2);
    await a.start();
    assert.equal((await a.wait(1)).remoteRequests,1);
    assert.deepEqual(requests.slice(start).map(r=>r.items),[[first],['Second section'],['Article on a different route']]);
    await a.exec(()=>{location.hash='/new-route';});
    await waitFor(a.stats,s=>!s.active);
    assert.equal(requests.length,start+3);
  });
  await a.stop();
}

try {
  const patch={provider:'ollama',baseUrl:origin+'/v1',model:'fixture',mode:'bilingual'};
  await boot(async({tab,message,evaluate})=>{
    await message('save-settings',{patch});
    const a=await tab();
    const initial=await a.command('get-state');
    assert.equal(initial.site.days,0);
    assert.equal(initial.settings.provider,patch.provider);
    await a.translate();
    await a.stop();
    assert.equal(await evaluate('indexedDB.databases().then(list=>list.length)'),0);
    await a.command('set-memory',{days:7});
    assert.equal((await a.translate()).remoteRequests,1);
    await a.reload();
    const hits=await a.translate();
    assert.equal(hits.memoryHits,1);
    assert.equal(hits.remoteRequests,0);
    assert.equal(hits.remainingChars,120000);
    assert.equal(requests.length,2);
    await a.stop();
    retry=true;
    const mixed=await a.translate([first,second]);
    assert.equal(mixed.memoryHits,1);
    assert.equal(mixed.remoteRequests,2);
    assert.equal(mixed.remoteChars,2*second.length);
    assert.equal(mixed.remainingChars,120000-mixed.remoteChars);
    assert.deepEqual(requests.slice(2).map(r=>r.items),[[second],[second]]);
    await a.stop();
    const b=await tab(other);
    assert.equal((await b.command('get-state')).site.days,0);
    await b.command('set-memory',{days:30});
    assert.equal((await b.translate()).remoteRequests,1);
    assert.equal(requests.length,5);
    await b.stop();
    const hosts=['127.0.0.1','localhost'];
    for(const host of hosts) {
      await message('set-rule',{host,rule:{auto:true,origin:'http://'+host,provider:patch.provider,baseUrl:patch.baseUrl}});
    }
    await Promise.all(hosts.map(host=>message('set-rule',{host,rule:{auto:false}})));
    await test('保留主机权限并发撤销两个自动站点，存储中不留规则',async()=>{
      assert.deepEqual((await message('get-rules')).rules,{});
      assert.deepEqual(await evaluate('chrome.scripting.getRegisteredContentScripts().then(s=>s.filter(x=>x.id.startsWith("byok-auto-")).map(x=>x.id))'),[]);
    });
  });
  await boot(async({tab,message,evaluate})=>{
    await test('重启后不再注册已撤销的站点脚本',async()=>{
      assert.deepEqual(await evaluate('chrome.scripting.getRegisteredContentScripts().then(s=>s.filter(x=>x.id.startsWith("byok-auto-")).map(x=>x.id))'),[]);
    });
    const a=await tab();
    assert.equal((await a.command('get-state')).site.days,7);
    assert.equal((await a.translate()).memoryHits,1);
    assert.equal(requests.length,5,'重启时不得重发');
    await a.stop();
    await message('save-settings',{patch:{...patch,baseUrl:origin+'/second'}});
    assert.equal((await a.translate()).remoteRequests,1);
    assert.equal(requests.at(-1).path,'/second/chat/completions');
    await a.stop();
    await message('save-settings',{patch});
    await a.command('set-memory',{days:0});
    await a.command('set-memory',{days:7});
    assert.equal((await a.translate()).remoteRequests,1);
    await a.stop();
    const b=await tab(other);
    assert.equal((await b.translate()).memoryHits,1);
    await b.stop();
    // 旧请求完成前清除并重新开启，既不能留下旧译文，也不能用新授权写旧结果。
    let release;
    delayed=new Promise(resolve=>{release=resolve;});
    const prior=requests.length;
    await a.fill(['A delayed answer']);
    await a.start();
    for (let i=0;i<100 && requests.length===prior;i++) await new Promise(r=>setTimeout(r,25));
    assert.equal(requests.length,prior+1);
    await message('clear-memory');
    assert.equal((await b.command('get-state')).site.days,0);
    await a.command('set-memory',{days:7});
    release();
    delayed=null;
    await a.wait(1);
    await a.stop();
    assert.equal(await evaluate('indexedDB.databases().then(list=>list.length)'),0);
    assert.equal((await a.translate(['A delayed answer'])).remoteRequests,1);
    await a.stop();
    await a.command('set-site-engine',{mode:'local'});
    await a.exec(()=>{
      Object.defineProperty(globalThis,'Translator',{configurable:true,value:{
        availability:async()=>'available',create:async()=>({
          translate:async()=>{globalThis.localCalls=(globalThis.localCalls || 0)+1;return '本机译文';},
          destroy(){}
        })
      }});
    });
    const before=requests.length;
    assert.equal((await a.translate([first])).localSegments,1);
    await a.stop();
    assert.equal((await a.translate([first])).memoryHits,1);
    assert.equal(await a.exec(()=>globalThis.localCalls),1);
    assert.equal(requests.length,before);
    await a.stop();
    await message('clear-all');
    assert.equal(await evaluate('indexedDB.databases().then(list=>list.length)'),0);
    assert.equal((await a.command('get-state')).site.days,0);
    await checkDispatch(tab,message,patch);
    await test('扩展弹窗实时显示累计用量，保存记忆不丢失待应用的本机引擎',async()=>{
      await message('clear-all');
      await message('save-settings',{patch});
      const active=await tab();
      const popup=await evaluate("chrome.tabs.create({url:chrome.runtime.getURL('popup.html'),active:false}).then(t=>t.id)");
      const doc="chrome.extension.getViews({tabId:"+popup+"})[0]?.document";
      const field=id=>doc+"?.getElementById('"+id+"')";
      const read=expr=>()=>evaluate(expr);
      await waitFor(read(field('translateBtn')+'?.disabled'),v=>v===false);
      const count=requests.length;
      await active.translate([first]);
      await waitFor(read(field('statsLine')+'.textContent'),v=>v.includes('1 次请求') && v.includes('15 字符'));
      await active.stop();
      await evaluate(`(()=>{
        const panel=${doc};
        panel.getElementById('siteSettings').open=true;
        for (const [id,value] of [['siteEngine','local'],['memoryDays','7']]) {
          const field=panel.getElementById(id);
          field.value=value;
          field.dispatchEvent(new Event('change'));
        }
        panel.getElementById('saveMemory').click();
      })()`);
      await waitFor(read(field('siteResult')+'.textContent'),v=>v.includes('7 天'));
      assert.equal(await evaluate(field('siteEngine')+'.value'),'local');
      assert.equal(await evaluate(field('translateBtn')+'.disabled'),true);
      assert.equal((await active.command('get-state')).settings.provider,patch.provider);
      await evaluate(field('saveEngine')+'.click()');
      await waitFor(()=>active.command('get-state'),s=>s.settings.provider==='local' && s.site.days===7);
      assert.equal(requests.length,count+1);
      await evaluate('chrome.tabs.remove('+popup+')');
    });
  });
  assert.equal(runs,2,'需要使用 Chrome 复核重启后命中');
  console.log('memory-extension-test: 2 launches, 2 origins, refresh, retry, clear, late response and local engine checked');
} finally {
  for (const server of servers) { server.close();server.closeAllConnections(); }
  rmSync(profile,{recursive:true,force:true});
}
