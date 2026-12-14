/* 真实 Chrome DOM + 本地模拟引擎。只验证发送范围、占位符与交互，不评判译文质量。 */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {withBrowser} from './ui-browser.mjs';
import {buildTranslateMessages} from '../lib/prompt.js';
import {normalizeGlossary,createGlossaryMatcher,restoreTerms} from '../lib/glossary.js';

const read = name => readFileSync(new URL(name,import.meta.url),'utf8');
const rows = JSON.parse(read('fixtures/precision.json'));
assert.equal(rows.length,30);

function fixture() {
  let handler;
  window.sent=[];
  window.opened=[];
  window.q = selector => document.querySelector(selector);
  window.wrap = () => Array.from(document.querySelectorAll('.byok-tr-wrapper'));
  window.byokOpenParagraph = wrapper => { opened.push(wrapper); return true; };
  window.chrome ||= {};
  chrome.runtime = {
    onMessage:{addListener(fn){handler=fn;}},
    sendMessage(msg,cb) {
      const settings={provider:'custom',baseUrl:'https://mock.invalid/v1',model:'test',targetLang:'zh-CN',
        mode:'bilingual',maxCharsPerRequest:1800,concurrency:3};
      if (msg.type==='byok:page-config') return cb({ok:true,settings});
      if (msg.type==='byok:begin-run') return cb({ok:true,runToken:'test',reading:window.reading});
      if (msg.type==='byok:refresh-terms') {
        window.updated=true;
        return cb({ok:true,hasGlossary:true,changed:msg.texts.map((t,i)=>t.includes('Alpha')?i:-1).filter(i=>i>=0)});
      }
      if (msg.type==='byok:translate') {
        sent.push(...msg.items.map(i=>i.text));
        const items=msg.items.map(({id,text})=>({id,text:(window.updated?'新 ':'旧 ')+text}));
        const reply=()=>cb({ok:true,items});
        if (window.delayed) return window.release=reply;
        return reply();
      }
      cb({ok:true});
    }
  };
  window.action = (type,extra={})=>new Promise(resolve=>handler({type:'byok:'+type,...extra},{},resolve));
  window.start = async (html,reading={})=>{
    await action('stop');
    sent.length=0;
    document.body.innerHTML='<main>'+html+'</main>';
    window.updated=false;
    window.reading=reading;
    await action('start');
  };
  addEventListener('contextmenu',e=>e.preventDefault());
}
let ran=false;
await withBrowser('precision-test',async({evaluate,until,send})=>{
  ran=true;
  await evaluate('('+fixture.toString()+')()');
  for(const name of ['lib/term-tokens.js','lib/reading-rules.js','content.js']) await evaluate(read('../'+name));
  assert.ok(await evaluate("typeof byokParagraphSource==='function'"),'没有可复核的精译记录');
  const start=(html,reading={})=>evaluate('start('+JSON.stringify(html)+','+JSON.stringify(reading)+')');
  const mouse=async (button,target='wrap()[1]')=>{
    const pos=await evaluate(`(()=>{const r=${target}.getBoundingClientRect();return {x:r.left+5,y:r.top+4}})()`);
    for (const type of ['mousePressed','mouseReleased']) await send('Input.dispatchMouseEvent',{
      ...pos,type,button,clickCount:1,modifiers:button==='left'?1:0
    });
  };
  await start('<p>Earlier point</p><p>Only this paragraph</p><p>Next point</p>');
  await until('wrap().length===3');
  await evaluate("wrap()[1].dispatchEvent(new MouseEvent('click',{bubbles:true,altKey:true}))");
  assert.equal(await evaluate('opened.length'),0);
  await mouse('left');
  await mouse('right');
  assert.ok((await evaluate("action('open-paragraph',{expectedUrl:location.href})")).ok);
  assert.ok(await evaluate('opened.length===2 && opened.every(w=>w===wrap()[1])'));
  assert.equal(await evaluate('byokParagraphSource(wrap()[1].cloneNode(true))'),null);
  await evaluate('window.adjacent=w=>{const {before,after}=byokParagraphContext(w);return {before,after}}');
  assert.deepEqual(await evaluate('adjacent(opened[0])'),{before:'Earlier point',after:'Next point'});
  assert.equal(await evaluate('byokParagraphSource(opened[0]).text'),'Only this paragraph');
  assert.equal(await evaluate("q('p:nth-of-type(2)').firstChild.data='Edited';byokParagraphSource(opened[0])"),null);
  await start('<p>Public sentence <span translate="no">Protected words</span></p>');
  await until('wrap().length===1');
  await mouse('right',"q('span[translate=no]')");
  assert.equal((await evaluate("action('open-paragraph',{expectedUrl:location.href})")).ok,false);
  await evaluate("q('main').insertAdjacentHTML('beforeend','<button class=byok-tr-wrapper id=fake>Ordinary control</button>');q('#fake').onclick=()=>window.pressed=true");
  await mouse('left',"q('#fake')");
  assert.equal(await evaluate('!!window.pressed'),true);
  await start('<p>Previous section</p><p role="heading">Title</p><p>Another section</p>');
  await until('wrap().length===3');
  assert.deepEqual(await evaluate('adjacent(wrap()[1])'),{before:'',after:''});
  for(const barrier of ['<h2>Another section</h2>','<form><p>Private</p></form>','<p hidden>Private</p>',
      '<p class="comments">Private</p>', '<div contenteditable>Draft</div>','<p translate="no">No</p>']) {
    await start('<p>Never crossed</p>'+barrier+'<p id="middle">Middle point</p>'+barrier+'<p>Do not read</p>',{exclude:['p.comments']});
    await until('!!q("#middle").dataset.byokId && wrap().length>=3');
    await evaluate("window.middle=wrap().find(w=>w.dataset.byokFor===q('#middle').dataset.byokId)");
    assert.deepEqual(await evaluate("adjacent(middle)"),{before:'',after:''},barrier);
  }
  await start('<p>Changed by 3%</p><p>Second point</p>');
  await until('wrap().length===2');
  const sameMarker=await evaluate("byokParagraphContext(wrap()[1])");
  assert.equal(sameMarker.before,'Changed by ⟦1⟧');
  assert.notEqual(await evaluate("q('p').firstChild.data='Changed by 5%';byokParagraphContext(wrap()[1]).signature"),sameMarker.signature);
  await start('<p>'+ 'long '.repeat(150) +'</p><p>Short point</p><p>'+ 'other '.repeat(150) +'</p>');
  await until('wrap().length===3');
  const context=await evaluate('byokParagraphContext(wrap()[1])');
  assert.ok(context.before.length+context.after.length<=600);
  await start('<p>Alpha term</p><p>Unchanged</p>');
  await until('wrap().length===2');
  await evaluate("window.keep=wrap()[1];sent.length=0");
  assert.equal((await evaluate("byokRefreshTerms()")).changed,1);
  await until("wrap().some(w=>w.textContent==='新 Alpha term')");
  assert.deepEqual(await evaluate('sent'),['Alpha term']);
  assert.ok(await evaluate('wrap()[1]===keep'));
  await evaluate("window.delayed=true");
  await start('<p>Alpha late</p><p>Not affected</p>');
  await until("!!window.release");
  await evaluate("window.delayed=false;byokRefreshTerms()");
  await until("wrap().some(w=>w.textContent==='新 Alpha late')");
  await evaluate('release()');
  await sleep(220);
  assert.deepEqual(await evaluate('wrap().map(w=>w.textContent)'),['新 Alpha late','旧 Not affected']);
  assert.deepEqual(await evaluate('sent'),['Alpha late','Not affected','Alpha late']);
  await evaluate("window.delayed=true;window.release=null");
  await start('<p>Alpha removed</p>');
  await until('!!window.release');
  await evaluate("q('p').remove()");
  await sleep(350);
  await evaluate('window.delayed=false;byokRefreshTerms()');
  await evaluate("release()");
  await sleep(150);
  await evaluate("q('main').innerHTML='<p>Alpha removed</p>'");
  await until("wrap().length===1");
  assert.equal(await evaluate("wrap()[0].textContent"),'新 Alpha removed');

  const entries = [
    {source:'pull request',target:'合并请求',targetLang:'zh-CN'},
    {source:'context window',target:'上下文窗口',targetLang:'zh-CN'}
  ];
  const match = createGlossaryMatcher(normalizeGlossary({entries,presets:[]}), 'zh-CN');
  let rejected=0,termHits=0;
  for(const row of rows) {
    await start('<p>'+row.html+'</p>');
    await until('wrap().length===1');
    const source=await evaluate('byokParagraphSource(wrap()[0])');
    assert.ok(source,row.html);
    const plan=match(source.text);
    const {messages}=buildTranslateMessages({items:[plan],targetLang:'zh-CN',preset:row.preset});
    const payload=JSON.parse(messages[1].content);
    assert.deepEqual(Object.keys(payload),['t1']);
    if (row.protectedValue) {
      assert.ok(!payload.t1.includes(row.protectedValue),row.html);
      assert.ok(source.translation.includes(row.protectedValue),row.html);
    }
    let reply='译 '+payload.t1;
    if(row.check==='drop') reply=reply.replace('⟦1⟧','');
    if(row.check==='duplicate') reply+='⟦1⟧';
    if(row.check==='extra') reply+='⟦9⟧';
    const result=await evaluate("byokRestoreParagraph(wrap()[0],"+JSON.stringify(restoreTerms(reply,plan.terms))+")");
    if(['drop','extra','duplicate'].includes(row.check)) {
      assert.equal(result,null,row.html);
      rejected++;
    } else {
      assert.ok(result && !result.includes('⟦'),row.html);
      assert.ok(result.includes(row.protectedValue));
      if(row.check==='term') {
        assert.equal(plan.terms.length,1);
        assert.ok(result.includes(plan.terms[0][1]));
        termHits++;
      }
    }
  }
  assert.equal(rejected,6);
  assert.equal(termHits,2);
  console.log('precision-test: 30 samples passed, 6 invalid responses rejected, 2 term hits restored');
});
assert.ok(ran,'需要 Chrome 验证精译');
