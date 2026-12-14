/* 在隔离的 Chrome 中使用真实内容脚本和术语还原函数，模拟词库匹配和本地模型。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { withBrowser } from './ui-browser.mjs';

function fixture() {
  document.body.innerHTML = '<main></main>';
  document.documentElement.lang = 'en';
  const listeners = [];
  let run = 0;
  const settings = {
    provider: 'local', baseUrl: '', targetLang: 'zh-CN', mode: 'bilingual',
    debug: true, maxCharsPerRequest: 6000, concurrency: 1, pageCharBudget: 120000
  };
  window.enabled = true;
  window.calls = [];
  window.action = (type, data = {}) => new Promise(resolve => {
    for (const listener of listeners) listener({ type: 'byok:' + type, ...data }, {}, resolve);
  });
  window.page = async (texts, data) => {
    await action('stop');
    document.querySelector('main').replaceChildren(...texts.map(text => {
      const p = document.createElement('p');
      p.textContent = text;
      return p;
    }));
    calls.length = 0;
    return action('start', data);
  };
  window.messages = type => calls.filter(m => m.type === type);
  window.output = () => [...document.querySelectorAll('.byok-tr-wrapper')].map(el => el.textContent);
  window.chrome ||= {};
  chrome.runtime = {
    onMessage: { addListener(fn) { listeners.push(fn); } },
    sendMessage(msg, cb) {
      calls.push(msg);
      if (msg.type === 'byok:page-config') return cb({
        ok: true, auto: false, hasGlossary: enabled, settings: { ...settings, onlineDictionary: !!window.dictionary },
        engines: { ai: [{id:'local',label:'本地'}], classic: [{id:'bing',label:'Bing'}] }
      });
      if (msg.type === 'byok:begin-run') return cb({ ok: true, runToken:'r' + ++run, hasGlossary: enabled });
      if (msg.type === 'byok:translate-quick') return cb({ok:true,items:[{id:'selection',text:'切换引擎后的译文'}]});
      if (msg.type === 'byok:word-data') return cb({ok:true,data:{
        word: msg.word, context: msg.context, definitions:[{meaning:'A pipeline is used'}]
      }});
      if (msg.type === 'byok:prepare-local-terms') {
        if (window.failTerms) return cb({ok:false,code:'GLOSSARY_LIMIT',error:'术语过多'});
        const target = msg.targetLang === 'ja' ? 'パイプライン' : '流水线';
        const items = msg.items.map(({id,text}) => {
          const term = text.includes('pull request') ? 'pull request' : 'pipeline';
          const translation = term === 'pull request' ? '合并请求' : target;
          return {
            id, text:text.replace(term,'{{TERM_1}}'),
            terms:text.includes(term) ? [['{{TERM_1}}',translation]] : [],
            direct:text===term ? translation : null
          };
        });
        if (window.delayTerms) {
          window.releaseTerms = () => cb({ok:true,items});
          return;
        }
        return cb({ok:true,items});
      }
      cb?.({ok:true});
    }
  };
  Object.defineProperty(window, 'Translator', { configurable:true, value:{
    availability: async () => window.unavailable ? 'unavailable' : 'available',
    async create() {
      calls.push({type:'create'});
      return {
        async translate(text) {
          calls.push({type:'local',text});
          if (window.holdLocal) await new Promise(resolve => { window.releaseLocal = resolve; });
          if (text.length > 1800) throw new DOMException('Too long','QuotaExceededError');
          return text.startsWith('Broken') ? '标记被删除' : '译文 ' + text;
        },
        destroy() {}
      };
    }
  }});
  window.center = el => {
    const rect = el.getBoundingClientRect();
    return {x:rect.left+rect.width/2,y:rect.top+rect.height/2};
  };
}

const source = path => readFileSync(new URL('../' + path, import.meta.url),'utf8');

await withBrowser('glossary-local-test', async ({send,evaluate,until,click}) => {
  await evaluate('(' + fixture.toString() + ')()');
  await evaluate(source('lib/reading-rules.js'));
  await evaluate(source('content.js'));
  const {stats} = await evaluate("page(['pipeline'],{targetLang:'ja'})");
  await until('output().length > 0');
  assert.deepEqual(await evaluate('output()'),['パイプライン']);
  assert.equal(await evaluate("messages('byok:begin-run')[0].targetLang"),'ja');
  assert.equal(await evaluate("messages('byok:prepare-local-terms')[0].runToken"),stats.runToken);
  assert.deepEqual(await evaluate("calls.filter(m=>['create','local','byok:debug-local'].includes(m.type))"),[]);
  // 旧页面未加载还原函数时也不能把标记显示出来。
  await evaluate("page(['A pipeline works'])");
  await until("action('get-stats').then(r=>r.stats.failed===1)");
  assert.deepEqual(await evaluate('output()'),[]);
  await evaluate(source('lib/term-tokens.js'));
  await evaluate("page(['A pipeline works','Broken pipeline','No glossary here','pipeline'])");
  await until("action('get-stats').then(r=>r.stats.done + r.stats.failed === 4)");
  assert.deepEqual(await evaluate('output()'),['译文 A 流水线 works','译文 No glossary here','流水线']);
  assert.equal(await evaluate("document.querySelector('p[data-byok-error]')?.textContent"),'Broken pipeline');
  assert.deepEqual(await evaluate("messages('byok:debug-local').map(m=>[m.text,m.result])"),[
    ['A {{TERM_1}} works','译文 A {{TERM_1}} works'],['Broken {{TERM_1}}','标记被删除'],
    ['No glossary here','译文 No glossary here']
  ]);
  await evaluate("page(['x'.repeat(1794)+' pipeline end'])");
  await until('output().length === 1');
  assert.match(await evaluate("output()[0]"), /流水线/);
  assert.equal(await evaluate("messages('local').slice(1).some(m=>m.text.includes('{{TERM_1}}'))"),true);

  await evaluate("action('stop')");
  await evaluate("calls.length=0; document.querySelector('main').innerHTML='<p>A pipeline runs <code>demo(44)</code>.</p>'; action('start')");
  await until('output().length===1');
  assert.deepEqual(await evaluate('output()'),['译文 A 流水线 runs demo(44).']);
  assert.equal(await evaluate("JSON.stringify(calls).includes('demo')"),false,'代码不能进入术语匹配、翻译或调试日志');
  assert.deepEqual(await evaluate("messages('byok:debug-local').map(m=>[m.text,m.result])"),[
    ['A {{TERM_1}} runs ⟦1⟧.','译文 A {{TERM_1}} runs ⟦1⟧.']
  ]);
  await evaluate("page(['x'.repeat(1798)+' 54321 ends'])");
  await until('output().length===1');
  assert.match(await evaluate("output()[0]"),/54321 ends/);
  assert.ok(await evaluate("messages('local').slice(1).some(m=>m.text.includes('⟦1⟧'))"));

  // 已经开始的批次也要暂停。选区取消后续译，停止后不再拆分或调用本地模型。
  await evaluate(source('lib/region-selectors.js'));
  await evaluate(source('lib/region-picker.js'));
  async function pickDuringTranslation(texts) {
    await evaluate("window.holdLocal=true; window.releaseLocal=null; page(" + JSON.stringify(texts) + ")");
    await until("!!window.releaseLocal");
    assert.ok((await evaluate("action('pick-region')")).ok);
    await evaluate("window.holdLocal=false; releaseLocal()");
    await until("messages('byok:debug-local').length>0");
    await sleep(150);
    assert.equal(await evaluate("messages('local').length"), 1, '选区期间不能再调用本地模型');
  }
  await pickDuringTranslation(['First line','Second line']);
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await until('output().length===2');
  assert.deepEqual(await evaluate("messages('local').map(m=>m.text)"), ['First line','Second line']);
  await pickDuringTranslation(['x'.repeat(1900)]);
  await evaluate("action('stop')");
  await sleep(150);
  assert.equal(await evaluate("messages('local').length"), 1, '停止后不能恢复旧轮次的长文分片');
  assert.deepEqual(await evaluate('output()'), []);

  await evaluate("window.unavailable=true; page(['A pipeline','pipeline'])");
  await until("action('get-stats').then(r=>r.stats.failed > 0)");
  assert.deepEqual(await evaluate('output()'),['流水线']);
  await evaluate("window.unavailable=false; window.delayTerms=true; page(['Delayed pipeline'])");
  await until('!!window.releaseTerms');
  await evaluate("action('stop')");
  await evaluate('releaseTerms(); window.delayTerms=false; window.releaseTerms=null');
  assert.deepEqual(await evaluate("messages('local')"),[]);
  await evaluate("window.failTerms=true; page(['Failed pipeline'])");
  await until("action('get-stats').then(r=>r.stats.failed>0)");
  assert.deepEqual(await evaluate("messages('local')"),[]);
  assert.deepEqual(await evaluate("output()"),[]);
  await evaluate("window.failTerms=false; enabled=false; page(['pipeline'])");
  await until('output().length > 0');
  assert.deepEqual(await evaluate("messages('byok:prepare-local-terms')"),[]);
  assert.deepEqual(await evaluate("output()"),['译文 pipeline']);
  await evaluate("action('stop')");

  // 只读观察测试卡片，交互仍由浏览器的可信按键和点击触发。
  const anchor = 'action = root.querySelector';
  await evaluate(source('selection.js').replace(anchor, 'window.sel = query => root.querySelector(query);' + anchor));
  await evaluate("enabled=true; document.body.style.padding='80px 30px'; void 0");
  async function select(text) {
    await evaluate(`(() => {
      document.activeElement?.blur();
      void action('reset-selection');
      const p=document.querySelector('p');
      p.style.cssText='overflow:hidden;white-space:nowrap;width:700px';
      p.textContent=${JSON.stringify(text)};
      const range=document.createRange();
      range.selectNodeContents(p);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      calls.length=0;
    })()`);
    for(const type of ['keyDown','keyUp']) {
      await send('Input.dispatchKeyEvent',{type,key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16});
    }
    await until("!!window.sel?.('.action.show')");
    await sleep(160);
    await click("sel('.action')");
  }
  await select('pipeline');
  await until("!sel('[data-copy]').disabled");
  assert.equal(await evaluate("sel('[data-trans]').textContent"),'流水线');
  const request=await evaluate("messages('byok:prepare-local-terms')[0]");
  assert.ok(request.quick && request.selectionId && !request.runToken);
  assert.deepEqual(request.items,[{id:'selection',text:'pipeline'}]);
  assert.equal(await evaluate("calls.some(m=>m.type==='create'||m.type==='local'||m.event==='exchange')"),false);
  await select('检查 pull request');
  await until("!sel('[data-copy]').disabled");
  assert.equal(await evaluate("sel('[data-trans]').textContent"),'检查 合并请求');
  assert.equal(await evaluate("calls.some(m=>m.type==='create'||m.type==='local'||m.event==='exchange')"),false);
  await select('检查 pull request before merge');
  await until("!sel('[data-copy]').disabled");
  assert.deepEqual(await evaluate("messages('local').map(m=>m.text)"), ['检查 {{TERM_1}} before merge']);
  assert.equal(await evaluate("sel('[data-trans]').textContent"),'译文 检查 合并请求 before merge');
  await select('A pipeline works');
  await until("!sel('[data-copy]').disabled");
  assert.equal(await evaluate("sel('[data-trans]').textContent"),'译文 A 流水线 works');
  const log = await evaluate("calls.find(m=>m.event==='exchange')");
  assert.equal(log.request.body.text,'A {{TERM_1}} works');
  assert.equal(log.response.body,'译文 A {{TERM_1}} works');
  await select('Broken pipeline');
  await until("sel('[data-status]').innerText.includes('术语')");
  assert.equal(await evaluate("sel('[data-trans]').textContent"),'');
  assert.equal(await evaluate("calls.filter(m=>m.event==='exchange').length"),1);
  await select('x'.repeat(1594)+' pipeline end');
  await until("!sel('[data-copy]').disabled");
  assert.match(await evaluate("sel('[data-trans]').textContent"), /流水线/);
  await evaluate("window.delayTerms=true");
  await select('Stale pipeline');
  await until('!!window.releaseTerms');
  await evaluate("void action('reset-selection');releaseTerms(); window.delayTerms=false");
  assert.deepEqual(await evaluate("messages('local')"),[]);
  assert.equal(await evaluate("sel('[data-trans]').textContent"),'');
  await evaluate("window.delayTerms=true; window.releaseTerms=null");
  await select('pipeline');
  await until('!!window.releaseTerms');
  await evaluate("sel('[data-engine]').focus()");
  for (const type of ['keyDown','keyUp']) {
    await send('Input.dispatchKeyEvent',{type,key:'b',code:'KeyB',windowsVirtualKeyCode:66,text:type==='keyDown'?'b':''});
  }
  await until("sel('[data-trans]').textContent==='切换引擎后的译文'");
  await evaluate('releaseTerms(); window.delayTerms=false');
  assert.equal(await evaluate("sel('[data-trans]').textContent"),'切换引擎后的译文');
  assert.equal(await evaluate("messages('byok:translate-quick').length"),1);
  assert.equal(await evaluate("messages('byok:translate-quick')[0].items[0].text"),'pipeline');
  await evaluate("window.dictionary=true;void action('floating-ball',{onlineDictionary:true})");
  await select('pipeline');
  await until("messages('local').length>0");
  assert.deepEqual(await evaluate("messages('byok:prepare-local-terms')"),[]);
  console.log('glossary-local-test: 2 passed, 0 failed');
});
