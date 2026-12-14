/* 临时 Chrome 配置。仅模拟已登记段落、后台、剪贴板和本机模型，按钮操作使用真实浏览器输入。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withBrowser } from './ui-browser.mjs';

function fixture() {
  document.body.innerHTML = '<main><p>Only this paragraph</p><p class="byok-tr-wrapper">当前译文</p><p>pipeline</p></main>';
  window.wrapper = document.querySelector('.byok-tr-wrapper');
  window.record = { text:'Only this paragraph', translation:wrapper.textContent, targetLang:'ja',
    original:'Only this paragraph', signature:'private-signature', runToken:'test-run' };
  window.neighbors = {before:'Earlier secret', after:'Later sentence',signature:'context-local-code'};
  window.byokParagraphSource = el => el === wrapper && el.isConnected ? {...record} : null;
  window.byokParagraphContext = () => ({...neighbors});
  window.byokRestoreParagraph = (el, text) => {
    if (el !== wrapper || record.text.includes('⟦1⟧') && !text.includes('⟦1⟧')) return null;
    return text.replace('⟦1⟧','demo(a)');
  };
  window.refreshes = 0;
  window.byokCanRefreshTerms = () => !window.inactive;
  window.byokRefreshTerms = async () => ({ok:true, changed:++refreshes});
  window.calls = [];
  window.messages = type => calls.filter(m => m.type === 'byok:' + type);
  window.quick = () => messages('translate-quick');
  window.latest = () => messages('preview-paragraph').at(-1);
  window.center = el => {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) throw Error('不可见控件');
    return {x:r.left+r.width/2, y:r.top+r.height/2};
  };
  Object.defineProperty(navigator, 'clipboard', {value:{writeText:async text => { window.copied=text; }}});
  Object.defineProperty(window, 'Translator', {value:{create:async () => ({
    async translate(text) {
      if (window.holdLocal) await new Promise(resolve => { window.finishLocal = resolve; });
      return '本机 ' + text;
    },
    destroy() { window.localDestroyed = true; }
  })}});
  const engines = [
    {id:'local', label:'Local', kind:'local', receiver:'本机'},
    {id:'bing', label:'Bing', kind:'classic', receiver:'classic.invalid'},
    {id:'custom', label:'Custom', kind:'ai', receiver:'ai.invalid'}
  ];
  let ticket = 0;
  window.chrome ||= {};
  chrome.runtime = {
    onMessage:{addListener(fn) { window.notify = (type,extra={}) => fn({type:'byok:'+type,...extra}); }},
    sendMessage(msg, cb) {
      calls.push(structuredClone(msg));
      const ok = body => cb({ok:true,...body});
      switch (msg.type) {
        case 'byok:page-config':
          return ok({settings:{provider:'bing',targetLang:'ja'},engines:{classic:[engines[1]]}});
        case 'byok:paragraph-engines':
          return ok({engines,current:'local'});
        case 'byok:preview-paragraph': {
          const receiver = engines.find(e=>e.id===msg.provider).receiver;
          const body = {receiver, text:msg.items[0].text.replace('Only', '{{TERM_1}}'),
            chars:msg.provider==='local'?0:msg.context?48:23, ticket:'ticket-'+(++ticket)};
          if (msg.context) body.context = {...msg.context, before:'Earlier [MASK]'};
          if (window.direct) Object.assign(body,{context:undefined, receiver:'本机术语库', chars:0});
          if (window.holdPreview) { window.finishPreview = () => ok(body); return; }
          return ok(body);
        }
        case 'byok:translate-quick': {
          const done = () => window.rejectQuick ? cb({ok:false,error:'接口已更改'}) :
            ok({items:[{id:'selection',text:window.dropNumber?'无标记':'精译 '+msg.items[0].text}]});
          if (window.holdQuick) { window.finishQuick = done; return; }
          return done();
        }
        case 'byok:prepare-local-terms':
          return ok({items:[{id:'selection',text:msg.items[0].text.replace('Only','{{TERM_1}}'), terms:[['{{TERM_1}}','仅']]}]});
        case 'byok:add-term':
          if (window.duplicate) return cb({ok:false,error:'同一范围已有此术语'});
      }
      return ok();
    }
  };
}

const read = path => readFileSync(new URL('../'+path, import.meta.url), 'utf8');
await withBrowser('paragraph-tools', async ({send,evaluate,until,click}) => {
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  await evaluate('(' + fixture.toString() + ')()');
  await evaluate(read('lib/term-tokens.js'));
  const anchor = 'action = root.querySelector';
  await evaluate(read('selection.js').replace(anchor, 'window.sel = query => root.querySelector(query);' + anchor));
  assert.equal(await evaluate('typeof byokOpenParagraph'),'function','译文缺少精译卡片入口');
  const act = async name => {
    await evaluate(`sel('[data-${name}]').scrollIntoView({block:'nearest'})`);
    await click(`sel('[data-${name}]')`);
  };
  const ready = () => until("!sel('[data-precision]').disabled && !sel('[data-precision]').hidden");
  const open = async () => {
    assert.equal(await evaluate('byokOpenParagraph(wrapper)'), true);
    await ready();
  };
  async function choose(control, value) {
    const key = await evaluate(`[...sel('[data-${control}]').options].find(o=>o.value==='${value}').text[0].toLowerCase()`);
    await evaluate(`sel('[data-${control}]').blur(); sel('[data-${control}]').focus()`);
    for (const type of ['keyDown','keyUp']) {
      await send('Input.dispatchKeyEvent',{type,key,text:type==='keyDown'?key:''});
    }
    await until(`sel('[data-${control}]').value === '${value}'`);
  }
  async function ai() {
    await open();
    await choose('engine','custom');
    await ready();
  }

  assert.equal(await evaluate("byokOpenParagraph(wrapper.cloneNode(true))"),false);
  await evaluate("record.text=record.original='x'.repeat(5001); byokOpenParagraph(wrapper)");
  assert.equal(await evaluate("messages('preview-paragraph').length"),0);
  assert.ok(await evaluate("sel('[data-status]').innerText.includes('5000')"));
  await evaluate("record.text=record.original='Only this paragraph'");
  await ai();
  assert.ok(await evaluate("sel('[data-current-translation]').innerText==='当前译文' && sel('[data-engine]').length===3"));
  assert.deepEqual(await evaluate("[...sel('[data-preset]').options].map(o=>o.value)"),['general','dev','ai','finance','english']);
  assert.equal(await evaluate("sel('[data-include-context]').checked"),false);
  assert.ok(await evaluate("sel('.card').innerText.includes('ai.invalid') && sel('.card').innerText.includes('23')"));
  assert.ok(await evaluate("sel('[data-preview]').innerText.includes('{{TERM_1}}')"));
  await evaluate("sel('[data-precision]').click()");
  assert.equal(await evaluate("byokVerifyParagraph({...latest(),text:record.text})"),false,
    '未确认时不能通过后台发送核对');
  assert.equal(await evaluate("quick().length + messages('prepare-local-terms').length"),0);
  await act('precision');
  await until("!sel('[data-copy]').disabled");
  const first = await evaluate('quick()[0]');
  assert.deepEqual(first.items,[{id:'selection',text:'Only this paragraph'}]);
  assert.ok(first.selectionId && first.ticket && first.runToken==='test-run' && first.targetLang==='ja');
  assert.equal(first.purpose,'paragraph');
  assert.equal(first.preset,'general');
  assert.equal(first.context,undefined);
  assert.doesNotMatch(await evaluate('JSON.stringify(calls)'), /private-signature|Earlier secret|当前译文/);
  await act('copy');
  assert.equal(await evaluate('window.copied'),'精译 Only this paragraph');
  assert.equal(await evaluate('wrapper.textContent'),'当前译文');

  // 再译和切换引擎不复用确认。预览中只能看到处理后的邻段。
  await act('precision');
  await ready();
  assert.equal(await evaluate('quick().length'),1);
  assert.ok(await evaluate("!sel('[data-copy]').disabled && sel('[data-copy]').textContent==='复制译文'"),
    '重新预览时仍可复制上次精译');
  await choose('preset','dev');
  await act('include-context');
  await ready();
  assert.match(await evaluate("sel('[data-preview]').innerText"), /Earlier \[MASK\][\s\S]*Later sentence/);
  assert.doesNotMatch(await evaluate("sel('[data-preview]').innerText"), /secret/);
  assert.ok(await evaluate("sel('.card').innerText.includes('48')"));
  await act('precision');
  const second = await evaluate('quick()[1]');
  assert.notEqual(first.ticket,second.ticket);
  assert.equal(second.preset,'dev');
  assert.deepEqual(second.context,{before:'Earlier secret',after:'Later sentence'});
  assert.doesNotMatch(await evaluate('JSON.stringify(calls)'),/context-local-code/);
  assert.equal(await evaluate("sel('[data-include-context]').checked"),false);

  await ai();
  await act('include-context');
  await evaluate("neighbors.before='Changed'");
  await act('precision');
  assert.equal(await evaluate('quick().length'),2,'邻段变动后旧预览无效');
  await ai();
  await act('include-context');
  await evaluate("neighbors.signature='updated-code'");
  await act('precision');
  assert.equal(await evaluate('quick().length'),2,'邻段编号相同但实际代码已变，旧预览无效');
  await ai();
  await evaluate("const now=performance.now.bind(performance);performance.now=()=>now()+301000");
  await act('precision');
  await evaluate("delete performance.now");
  assert.equal(await evaluate('quick().length'),2,'已过期的预览不可复用');
  await ai();
  await evaluate("record.signature='changed'");
  await act('precision');
  assert.equal(await evaluate('quick().length'),2,'本地原文变动后旧预览无效');
  await ai();
  await evaluate("location.hash='another-route'");
  if (await evaluate("!!sel('.card.open')")) await act('precision');
  assert.equal(await evaluate('quick().length'),2,'路由切换后旧预览无效');
  await evaluate('window.direct=true');
  await ai();
  assert.ok(await evaluate("!sel('[data-include-context]').getClientRects().length && sel('[data-receiver]').innerText.includes('本机术语库')"));
  await evaluate('window.direct=false');

  await open();
  await evaluate('window.holdPreview=true');
  await choose('engine','bing');
  await evaluate('window.holdPreview=false');
  await choose('engine','custom');
  await evaluate('finishPreview()');
  assert.ok(await evaluate("sel('.card').innerText.includes('ai.invalid')"),'旧引擎迟到的预览应丢弃');
  await evaluate("window.holdQuick=true");
  await act('precision');
  assert.ok(await evaluate('byokVerifyParagraph({...quick().at(-1), text:record.text})'));
  await act('close');
  assert.ok(await evaluate("messages('cancel-selection').some(m=>m.selectionId===quick().at(-1).selectionId)"));
  await evaluate('finishQuick()');
  assert.equal(await evaluate("sel('[data-trans]').textContent"),'');
  assert.equal(await evaluate('byokVerifyParagraph({...quick().at(-1),text:record.text})'),false);
  await ai();
  await act('include-context');
  await act('precision');
  await evaluate("neighbors.signature='during-response'");
  assert.equal(await evaluate('byokVerifyParagraph({...quick().at(-1),text:record.text})'),false);
  await evaluate('finishQuick()');
  assert.equal(await evaluate("sel('[data-trans]').textContent"),'','回填前邻段签名变化不得渲染');
  await ai();
  await act('precision');
  await evaluate("notify('stop');finishQuick()");
  assert.ok(await evaluate("!sel('.card.open') && messages('cancel-selection').some(m=>m.selectionId===quick().at(-1).selectionId)"),
    '网页任务结束后关闭精译并撤销请求');
  await ai();
  await act('precision');
  await evaluate("record.runToken='other'; finishQuick(); window.holdQuick=false");
  assert.equal(await evaluate("sel('[data-trans]').textContent"),'','旧任务回包不渲染');

  await evaluate("record.text='Only ⟦1⟧'; record.original='Only demo(a)'");
  await open();
  assert.ok(await evaluate("!sel('[data-preset]').getClientRects().length && !latest().preset && !latest().context"));
  await act('precision');
  await until("sel('[data-trans]').textContent==='本机 仅 demo(a)'");
  assert.ok(await evaluate("messages('prepare-local-terms').at(-1).quick && messages('prepare-local-terms').at(-1).ticket"));
  await evaluate('window.holdLocal=true');
  await open();
  await act('precision');
  await until("!!window.finishLocal");
  await act('close');
  assert.ok(await evaluate('window.localDestroyed'),'关闭后停止本机精译');
  await evaluate('finishLocal();window.holdLocal=false');
  assert.equal(await evaluate("sel('[data-trans]').textContent"),'');
  await open();
  await choose('engine','bing');
  await act('precision');
  assert.ok(await evaluate("!quick().at(-1).preset && !quick().at(-1).context && quick().at(-1).provider==='bing'"));
  assert.equal(await evaluate("sel('[data-trans]').textContent"),'精译 Only demo(a)');
  await ai();
  await evaluate('window.dropNumber=true');
  await act('precision');
  assert.equal(await evaluate("sel('[data-trans]').textContent"),'');
  assert.doesNotMatch(await evaluate('JSON.stringify(calls)'),/demo\(a\)/);
  await evaluate('window.dropNumber=false;window.rejectQuick=true');
  await act('precision');
  await act('precision');
  assert.match(await evaluate("sel('[data-status]').innerText"),/接口已更改/);
  await evaluate('window.rejectQuick=false');

  // 术语先保存，只有点击「更新」后才允许局部更新。重复项保留输入。
  await ai();
  await act('add-term');
  assert.equal(await evaluate("sel('[data-term-scope]').value"),'site');
  await evaluate("sel('[data-term-source]').value='Only'; sel('[data-term-target]').value='のみ'; window.duplicate=true");
  await act('save-term');
  assert.match(await evaluate("sel('.card').innerText"),/同一范围已有此术语/);
  await evaluate('window.duplicate=false');
  await act('save-term');
  assert.deepEqual(await evaluate("messages('add-term').at(-1)"),{type:'byok:add-term',scope:'site',source:'Only',target:'のみ',targetLang:'ja'});
  assert.equal(await evaluate('refreshes'),0);
  await act('refresh-terms');
  assert.equal(await evaluate('refreshes'),1);
  await act('close');
  await evaluate(`document.activeElement.blur(); const r=document.createRange();r.selectNodeContents(document.querySelector('p:last-child'));
    getSelection().removeAllRanges();getSelection().addRange(r)`);
  for (const type of ['keyDown','keyUp']) {
    await send('Input.dispatchKeyEvent',{type,key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16});
  }
  await until("!!sel('.action.show')");
  await click("sel('.action')");
  await until("!sel('[data-copy]').disabled");
  assert.ok(await evaluate("sel('[data-precision]').hidden && !quick().at(-1).purpose"));
  await act('add-term');
  assert.equal(await evaluate("sel('[data-term-source]').value"),'pipeline');
  await choose('term-scope','global');
  await evaluate("window.inactive=true");
  await act('save-term');
  assert.equal(await evaluate("messages('add-term').at(-1).scope"),'global');
  assert.equal(await evaluate("sel('[data-refresh-terms]').hidden"),true);
  await act('close');
  await send('Emulation.setDeviceMetricsOverride',{width:320,height:540,mobile:false,deviceScaleFactor:1});
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'},
    {name:'prefers-reduced-motion',value:'reduce'}]});
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  await evaluate("record.text=record.original='a'.repeat(5000);record.translation='b'.repeat(5000)");
  await ai();
  assert.ok(await evaluate(`['.card','.head','.foot','[data-receiver]','[data-precision]'].every(s=>{
    const el=sel(s), r=el.getBoundingClientRect();
    return r.left>=0 && r.right<=320 && r.top>=0 && r.bottom<=540 && el.scrollWidth<=el.clientWidth;
  })`),'窄屏长段仍能看到接收方和确认按钮');
  console.log('paragraph-tools: passed');
});
