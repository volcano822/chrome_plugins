/* 隔离 Chrome，使用合成页面、模拟扩展后台和本地模型。只用浏览器输入操作发起请求。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { withBrowser } from './ui-browser.mjs';

await withBrowser('selection-ui-test', async ({ send, evaluate, until, mouse, click }) => {
  async function select(element) {
    const { x, y, right } = await evaluate(`rangeBounds('${element}')`);
    await mouse('mousePressed', x + 0.5, y, 1);
    await mouse('mouseMoved', right - 0.5, y, 1);
    await mouse('mouseReleased', right - 0.5, y);
    await until("!!window.sel?.('.action.show')");
    await sleep(180);
  }
  async function translate(element) {
    if (await evaluate("!!window.sel?.('.card.open')")) await click("sel('[data-close]')");
    await select(element);
    await click("sel('.action')");
    await until("sel('.card.open') && !sel('[data-copy]').disabled");
    await sleep(180);
  }
  async function selectContents(id) {
    await evaluate(`(() => {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById('${id}'));
      const chosen = window.getSelection();
      chosen.removeAllRanges();
      chosen.addRange(range);
    })()`);
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key:'Shift',code:'ShiftLeft', windowsVirtualKeyCode:16 });
    }
    await sleep(140);
  }
  async function chooseBing() {
    await evaluate("sel('[data-engine]').focus()");
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', {
        type, key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66, text: type === 'keyDown' ? 'b' : ''
      });
    }
    await until("sel('[data-engine]').value === 'bing' && !sel('[data-copy]').disabled");
  }
  await evaluate(`(() => {
    document.body.innerHTML = '<main><p id="a">First selected passage</p><p id="b" style="margin-top:410px">Second selected passage</p>' +
      '<p id="c">Third selected passage</p><p>The <span id="w">ship</span> will sail. <span contenteditable="plaintext-only">Draft</span></p>' +
      '<p id="mixed">A <span id="w2">river</span> beside <span contenteditable="true">InlineDraft</span><span style="opacity:0">Invisible</span> a hill.</p>' +
      '<p contenteditable="true" id="editor">Private text</p></main>';
    document.body.style.cssText = 'font:18px/1.5 sans-serif;padding:25px;min-height:1800px';
    window.calls = [];
    window.prefs = { provider:'local', targetLang:'zh-CN', baseUrl:'', onlineDictionary:false, remoteContext:false };
    window.listeners = [];
    window.notify = (type,extra={}) => listeners.forEach(fn => fn({type,...extra}));
    window.chrome ||= {};
    window.chrome.runtime = {
      onMessage: { addListener(fn) {listeners.push(fn)} },
      sendMessage(msg,cb) {
        calls.push(msg);
        let res={ok:true};
        if(msg.type==='byok:page-config') res={ok:true,incognito:!!window.incognito,settings:{...prefs},engines:{
          classic:[{id:'bing',label:'Bing'}],ai:[{id:'local',label:'本地'}]
        }};
        if(msg.type==='byok:ball-config') res={ok:true,enabled:true,onlineDictionary:prefs.onlineDictionary};
        if(msg.type==='byok:word-data') res={ok:true,data:{word:msg.word,context:msg.context,example:msg.context,
          definitions:[{meaning:'A definition',example:'The ship will sail.'}]}};
        if(msg.type==='byok:translate-quick') res={ok:true,items:msg.items.map(i=>({...i,text:'译文'}))};
        if(msg.type==='byok:word-data' && window.deny) res={ok:false,code:'DICTIONARY_DISABLED',error:'联网词典已关闭'};
        if(msg.type==='byok:translate-quick' && window.delayQuick) {
          window.resolveQuick=()=>cb(res);
          return;
        }
        if(cb) cb(res);
        return Promise.resolve(res);
      }
    };
    window.quick = () => calls.filter(m=>m.type==='byok:translate-quick');
    Object.defineProperty(window,'Translator',{configurable:true,value:{create:async()=>({
      translate:async text=>{calls.push({type:'local',text});return '本地译文'},destroy(){}
    })}});
    window.center = e => {
      const r = e.getBoundingClientRect();
      if (!r.width || !r.height) throw Error('不可见按钮');
      return {x:r.x+r.width/2,y:r.y+r.height/2};
    };
    window.rangeBounds = id => {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById(id));
      const r = range.getBoundingClientRect();
      return {x:r.x,y:r.y+r.height/2,right:r.right};
    };
  })()`);
  // 测试实例保留自身 UI 引用，生产版的 closed 根不开放查询接口。
  for (const [file, name, ref] of [['selection', 'sel', 'root'], ['ball', 'ball', 'shadow']]) {
    const js = readFileSync(new URL('../' + file + '.js', import.meta.url), 'utf8');
    const anchor = file === 'selection' ? 'action = root.querySelector' : 'btn = shadow.querySelector';
    assert.ok(js.includes(anchor));
    await evaluate(js.replace(anchor, `window.${name} = selector => ${ref}.querySelector(selector);\n    ${anchor}`));
  }
  await translate('a');
  assert.equal(await evaluate("calls.some(m=>m.type==='byok:debug-selection')"),false);
  await click("sel('[data-pin]')");
  await select('b');
  await chooseBing();
  assert.equal(await evaluate('quick()[0].items[0].text'), 'First selected passage', '固定卡不能发送新选区');
  assert.equal(await evaluate("sel('[data-source]').textContent"), 'First selected passage');
  await evaluate('window.scrollBy(0,20)');
  await sleep(100);
  assert.ok(await evaluate("!!sel('.card.open')"), '滚动不能关闭固定卡');
  await click("sel('[data-close]')");
  await evaluate("prefs.debug=true");
  await translate('c');
  const localLog = await evaluate("calls.find(m=>m.type==='byok:debug-selection' && m.event==='exchange')");
  assert.equal(localLog?.request?.body?.text,'Third selected passage');
  assert.equal(localLog.request.body.sourceLang,'en');
  assert.equal(localLog.response.body,'本地译文');
  await evaluate("prefs.debug=false");
  assert.equal(await evaluate("sel('[data-engine]').value"), 'local');
  assert.equal(await evaluate('quick().length'), 1);
  await translate('w');
  assert.equal(await evaluate("calls.filter(m=>m.type==='byok:word-data').length"), 0, '默认查词不得联网');
  await evaluate(`prefs.onlineDictionary=true; prefs.provider='bing';
    notify('byok:floating-ball',{enabled:true,onlineDictionary:true})`);
  await translate('w2');
  assert.equal(await evaluate("sel('[data-feedback]').hidden"), false);
  assert.equal(await evaluate("quick().at(-1).items.some(i=>i.id==='ctx')"), false);
  assert.doesNotMatch(await evaluate('JSON.stringify(quick().at(-1))'), /InlineDraft|Invisible|beside/);
  await evaluate('prefs.remoteContext = true; window.incognito = true');
  await translate('w');
  assert.equal(await evaluate("sel('[data-feedback]').hidden"), true, '无痕窗口隐藏单词评价');
  await evaluate('window.incognito = false');
  assert.equal(await evaluate("sel('[data-context-text] mark')?.textContent"), 'ship');
  assert.equal(await evaluate("quick().at(-1).items.find(i=>i.id==='ctx')?.text"), 'The ship will sail.');
  await translate('w2');
  assert.doesNotMatch(await evaluate('JSON.stringify(calls)'), /InlineDraft|Invisible/);
  assert.ok(await evaluate('quick().at(-1).selectionId'));
  assert.equal(await evaluate('quick().at(-1).defaultProvider'), 'bing');
  await evaluate("notify('byok:reset-selection')");
  assert.equal(await evaluate("!!sel('.card.open')"), false);
  await evaluate("notify('byok:selection-enabled',{enabled:false})");
  const r = await evaluate("rangeBounds('a')");
  await mouse('mousePressed',r.x,r.y,1);
  await mouse('mouseMoved',r.right,r.y,1);
  await mouse('mouseReleased',r.right,r.y);
  await sleep(150);
  assert.equal(await evaluate("!!sel('.action.show')"), false);
  await evaluate("notify('byok:selection-enabled',{enabled:true})");
  await select('b');
  await evaluate("sel('.action').click(); ball('.ball').click()");
  assert.equal(await evaluate("!!sel('.card.open') || calls.some(m=>m.type==='byok:toggle')"), false, '合成事件不发起翻译');
  await evaluate("notify('byok:reset-selection')");
  const count = await evaluate('quick().length');
  await selectContents('mixed');
  assert.equal(await evaluate("!!sel('.action.show')"), false, '横跨编辑器的选区不可翻译');
  await selectContents('editor');
  assert.equal(await evaluate("!!sel('.action.show')"), false, '编辑器内不可翻译');
  await evaluate(`document.activeElement.blur();
    const long=document.createElement('p');long.id='long';long.textContent='x'.repeat(5001);
    long.style.cssText='position:fixed;left:30px;top:90px;width:600px;white-space:nowrap;overflow:hidden';
    document.body.appendChild(long); void 0`);
  await selectContents('long');
  await click("sel('.action')");
  assert.ok(await evaluate("sel('[data-retry]').hidden && sel('[data-engine]').disabled && sel('[data-status]').innerText.includes('5000')"));
  await evaluate("notify('byok:reset-selection');document.querySelector('#long').remove(); window.deny=true");
  await select('w');
  await click("sel('.action')");
  await until("sel('[data-status]').innerText.includes('已关闭')");
  assert.equal(await evaluate("quick().length"), count, '撤销查词授权不能改走普通翻译');
  await evaluate("notify('byok:reset-selection');window.delayQuick=true");
  await select('a');
  await click("sel('.action')");
  await until("!!window.resolveQuick");
  await sleep(240);
  await click("sel('[data-close]')");
  assert.ok(await evaluate("calls.some(m=>m.type==='byok:cancel-selection' && m.selectionId===quick().at(-1).selectionId)"));
  await evaluate('window.resolveQuick()');
  assert.equal(await evaluate("sel('[data-trans]').textContent"), '', '取消后不渲染迟到译文');
  // 拖到左上角，悬浮面板必须能在视口内完整显示。
  const pos = await evaluate("center(ball('.ball'))");
  await mouse('mouseMoved',pos.x,pos.y);
  await mouse('mousePressed',pos.x,pos.y,1);
  await mouse('mouseMoved',pos.x-14,pos.y,1);
  await mouse('mouseMoved',18,18,1);
  await mouse('mouseReleased',18,18);
  await mouse('mouseMoved',17,17);
  await sleep(350);
  const overlay = await evaluate(`({
    panel: ball('.panel').getBoundingClientRect().toJSON(),
    open: !!ball('.panel.open'),
    button: ball('.ball').getBoundingClientRect().toJSON()
  })`);
  const { panel, button, open } = overlay;
  assert.ok(button.left < 10 && open && panel.left >= 0 && panel.top >= 0 &&
    panel.right <= 960 && panel.bottom <= 900, '悬停面板应翻转到视口内 ' + JSON.stringify(overlay));
  console.log('selection-ui-test: 1 passed, 0 failed');
});
