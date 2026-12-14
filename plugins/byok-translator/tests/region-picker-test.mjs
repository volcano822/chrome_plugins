/* 只有测试页能检查封闭的 shadow root。选择及确认使用 Chrome 真实输入。 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { withBrowser } from './ui-browser.mjs';

const picker = new URL('../lib/region-picker.js', import.meta.url);
assert.ok(existsSync(picker), '缺少选区入口 lib/region-picker.js');

await withBrowser('region-picker', async ({ send, evaluate, until, mouse, click }) => {
  for (const file of ['reading-rules', 'region-selectors', 'region-picker', 'region-picker']) {
    await evaluate(readFileSync(new URL('../lib/' + file + '.js', import.meta.url), 'utf8'));
  }
  await evaluate(`
    document.body.innerHTML = '<main style="padding:170px 20px 500px">' +
      '<section id="account-9372" class="person-alice post-body">' +
      '<p><a href="#link"><span>Only here</span></a></p><p>More <code>Private</code></p></section>' +
      '<section>Other content</section><section><p contenteditable>Draft</p></section></main>';
    window.original = document.body.innerHTML;
    window.q = selector => document.querySelector(selector);
    window.center = el => {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) throw Error('元素不可见');
      return { x:r.left + r.width / 2, y:r.top + r.height / 2 };
    };
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function(options) {
      const root = attach.call(this, options);
      window.pickerRoot = root;
      return root;
    };
    window.out = [];
    window.launch = options => byokRegionPicker.start({
      label:'原文将发送至 mock.invalid <img>',
      isAllowed:el => !el.closest('[contenteditable]'),
      onSelect:({element, selector, action}) => out.push({tag:element.localName, selector, action,
        matched:!!selector && q(selector) === element && document.querySelectorAll(selector).length === 1}),
      ...options
    });
    window.btn = action => pickerRoot.querySelector('[data-action="' + action + '"]');
    window.visible = action => !!btn(action)?.getClientRects().length;
    window.openPicker = () => !!q('#byok-region-host');
    window.hits = 0;
    q('a').addEventListener('click', () => { hits++; });
    launch(); launch();
  `);
  const button = action => click(`btn('${action}')`);
  const link = () => click("q('span')");
  const escape = () => send('Input.dispatchKeyEvent', {type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  assert.equal(await evaluate("document.querySelectorAll('#byok-region-host').length"), 1);
  assert.equal(await evaluate("q('#byok-region-host').shadowRoot"), null);
  await evaluate("q('span').click()");
  assert.ok(await evaluate("!visible('once')"));
  await click("q('[contenteditable]')");
  await click("q('code')");
  assert.ok(await evaluate("!visible('once')"));
  const {x,y} = await evaluate("center(q('span'))");
  await mouse('mouseMoved', x, y);
  await until("pickerRoot.querySelector('.mark').getBoundingClientRect().width > 0");
  await link();
  assert.equal(await evaluate("location.hash"), '');
  assert.ok(await evaluate("hits===0 && out.length===0"));
  assert.ok(await evaluate("pickerRoot.textContent.includes('原文将发送至 mock.invalid <img>') && !pickerRoot.querySelector('img')"));
  assert.ok(await evaluate("btn('include').disabled && btn('exclude').disabled"), '重复段落不可按位置保存');
  await evaluate(`
    btn('once').click();
    btn('parent').click();
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
  `);
  assert.ok(await evaluate("openPicker() && out.length===0 && btn('include').disabled"));
  await button('parent');
  assert.ok(await evaluate("!btn('include').disabled && !btn('exclude').disabled"));
  await button('include');
  assert.ok(await evaluate("!openPicker() && document.body.innerHTML===original"));
  const chosen = await evaluate('out[0]');
  assert.ok(chosen.tag === 'section' && chosen.matched && chosen.action === 'include');
  assert.match(chosen.selector, /section\.post-body$/);
  assert.doesNotMatch(chosen.selector, /account|alice|9372|Only|nth-/);

  await evaluate('launch()');
  await link();
  await button('once');
  const paragraph = {tag:'p',selector:'',action:'once',matched:false};
  assert.deepEqual(await evaluate('out[1]'), paragraph);

  await evaluate('launch()');
  await link();
  await button('parent');
  await evaluate("q('section').after(q('section').cloneNode(true))");
  await button('exclude');
  assert.ok(await evaluate("openPicker() && out.length===2"), '同结构区域出现后不得保存规则');
  await evaluate("q('section + section').remove()");
  await link();
  await button('parent');
  await button('exclude');
  assert.deepEqual(await evaluate('out[2]'), {...chosen, action:'exclude'});

  await evaluate('launch()');
  await link();
  await evaluate("q('p').contentEditable='true'");
  await button('once');
  assert.ok(await evaluate("out.length===3 && openPicker()"), '确认前重新检查隐私');
  await escape();
  assert.ok(await evaluate("!openPicker()"));
  await evaluate("q('p').removeAttribute('contenteditable'); launch(); byokRegionPicker.stop()");
  await link();
  assert.ok(await evaluate("!openPicker() && hits===1 && location.hash==='#link'"), '退出后恢复链接行为');

  await send('Emulation.setDeviceMetricsOverride',{width:320,height:580,mobile:false,deviceScaleFactor:1});
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'}]});
  await evaluate('launch()');
  await link();
  assert.ok(await evaluate(`[...pickerRoot.querySelectorAll('button')].every(button=>{
    const r = button.getBoundingClientRect();
    return r.left>=0 && r.right<=320 && r.bottom<=580 && r.top>=0;
  })`));
  await button('cancel');
  await evaluate("launch(); q('#byok-region-host').remove()");
  await link();
  assert.ok(await evaluate("hits===2 && out.length===3 && document.body.innerHTML===original"));

  await evaluate("launch({persistent:false})");
  await link();
  await button('parent');
  assert.ok(await evaluate("!visible('include') && !visible('exclude')"));
  await button('once');
  assert.deepEqual(await evaluate('out[3]'), {...paragraph,tag:'section'});

  await evaluate("launch({paragraph:true,initial:q('span'),isAllowed:el=>el.matches('p')})");
  assert.ok(await evaluate("out.length===4 && visible('once') && btn('once').textContent==='翻译这一段'"));
  assert.ok(await evaluate("!visible('include') && !visible('exclude') && !visible('parent')"));
  await button('once');
  assert.deepEqual(await evaluate('out[4]'), paragraph);
  await evaluate("launch({paragraph:true,initial:q('code'),isAllowed:el=>el.matches('p')})");
  assert.ok(await evaluate("!visible('once')"), '不可从代码段扩大为其所在段落');
  await link();
  await evaluate("q('p').replaceWith(q('p').cloneNode(true))");
  await button('once');
  assert.equal(await evaluate('out.length'), 5, '替换后的节点未获授权');

  // 每次选区只解除一次队列暂停。取消、换页和重复停止不能提交内容。
  await evaluate(`
    window.events = [];
    window.startPaused = () => launch({
      onSelect: () => events.push('select'),
      onClose: () => events.push(openPicker() ? 'still-open' : 'closed')
    });
    startPaused(); startPaused();
    byokRegionPicker.stop(); byokRegionPicker.stop();
  `);
  assert.deepEqual(await evaluate('events'), ['closed','closed']);
  await evaluate("events.length=0; startPaused(); q('#byok-region-host').remove()");
  assert.deepEqual(await evaluate('events'), ['closed']);
  await evaluate('startPaused()');
  await button('cancel');
  await evaluate('startPaused()');
  await escape();
  assert.deepEqual(await evaluate('events'), ['closed','closed','closed']);
  await evaluate("events.length=0; startPaused()");
  await link();
  await evaluate("location.hash='#other'");
  await until('!openPicker()');
  assert.deepEqual(await evaluate('events'), ['closed']);
  await evaluate('events.length=0; startPaused()');
  await link();
  await button('once');
  assert.deepEqual(await evaluate('events'), ['closed','select']);

  await evaluate(`
    const block = document.createElement('div');
    block.textContent = 'Standalone block';
    document.body.append(block);
    launch({initial:block});
  `);
  assert.ok(await evaluate("visible('include') && !btn('include').disabled"), '工具自身不应让页面唯一容器变成重复项');
  await button('include');
  assert.ok(await evaluate("out.at(-1).matched && out.at(-1).tag==='div'"));

  // 人工控制指纹完成顺序。真实链接、摘要和刷新由 card-region-test 另测。
  await send('Emulation.setDeviceMetricsOverride',{width:980,height:700,mobile:false,deviceScaleFactor:1});
  await evaluate(`
    document.body.innerHTML='<main><ul style="display:flex;padding-top:180px;gap:20px">' +
      [1,2,3,4].map(n=>'<li><article><a href="/read/'+n+'"><div style="width:130px;height:130px">Image</div><h3>Title '+n+'</h3></a></article></li>').join('')+
      '</ul></main>';
    window.byokCardRegions = {
      groupFor(el){
        const item=el?.closest('li');
        if(item)return {item,group:item.parentElement,items:[...item.parentElement.children]};
      },
      signature:item=>item.querySelector('a').getAttribute('href'),
      ruleFor(item){
        const link=this.signature(item);
        return new Promise(resolve=>pendingCards.push(()=>resolve({
          rule:'card:v1:test'+link.at(-1),current:()=>this.signature(item)===link
        })));
      }
    };
    window.pendingCards=[];
    window.launchCards=(options={})=>launch({onSelect:({action,element,selector})=>out.push([action,element.localName,selector]),...options});
    launchCards();
  `);
  const card = n => click("q('li:nth-child("+n+") div')");
  await card(3);
  assert.equal(await evaluate('pendingCards.length'),1,'选中卡片后准备本机指纹');
  await card(2);
  await evaluate('pendingCards.shift()()');
  assert.ok(await evaluate("btn('include').disabled"),'上一张卡片的结果不得启用保存');
  await evaluate('pendingCards.shift()()');
  await until("visible('include') && !btn('include').disabled");
  assert.ok(await evaluate("pickerRoot.querySelector('.hint').textContent.includes('链接指纹')"));
  await button('group');
  assert.ok(await evaluate("visible('back') && pickerRoot.querySelector('.hint').textContent.includes('4')"));
  await button('back');
  await evaluate('pendingCards.shift()()');
  await until("!btn('include').disabled");
  await button('include');
  assert.deepEqual(await evaluate('out.at(-1)'),['include','li','card:v1:test2']);
  await evaluate('launchCards()');
  await card(3);
  await evaluate('pendingCards.shift()()');
  await until("!btn('exclude').disabled");
  await evaluate("q('li:nth-child(3) a').href='/other'");
  await button('exclude');
  assert.ok(await evaluate("openPicker() && !visible('once')"),'主链接变化必须重选');
  await card(1);
  await button('group');
  await evaluate("q('li:nth-child(2) a').href='/replacement'");
  await button('include');
  assert.ok(await evaluate("openPicker() && !visible('once')"),'整组确认前其他卡片换链接也应重选');
  await card(1);
  await button('group');
  await evaluate("q('ul').append(q('li').cloneNode(true))");
  await button('include');
  assert.ok(await evaluate("openPicker() && !visible('once')"),'整组预览后不能无提示增加卡片');
  await escape();
  await evaluate('pendingCards.length=0;launchCards({persistent:false})');
  await card(3);
  assert.ok(await evaluate("pendingCards.length===0 && !visible('include') && !visible('exclude')"));
  await button('once');
  assert.deepEqual(await evaluate('out.at(-1)'),['once','li','']);
  await evaluate('delete window.byokCardRegions');

  // 接入真实网页脚本。仅替换扩展消息端口，翻译请求始终留在测试页。
  await evaluate(`
    document.body.innerHTML = original;
    window.requests = [];
    window.settings = {provider:'custom',baseUrl:'https://mock.invalid/v1',model:'test',
      targetLang:'zh-CN',mode:'bilingual',maxCharsPerRequest:1800,concurrency:1};
    window.chrome ||= {};
    chrome.runtime = {
      onMessage:{addListener(fn) {
        window.action = (type, extra) => new Promise(resolve => fn({type:'byok:'+type,...extra}, {}, resolve));
      }},
      sendMessage(msg, reply) {
        if (msg.type==='byok:page-config' && !window.initialConfig) {
          window.initialConfig=()=>reply({ok:true,auto:true,settings:{...settings}});
          return;
        }
        if (msg.type==='byok:page-config') return reply({ok:true,settings:{...settings}});
        if (msg.type==='byok:begin-run') return reply({ok:true,runToken:'picker-test',reading:{}});
        if (msg.type==='byok:translate') {
          requests.push(msg.items.map(i=>i.text));
          return reply({ok:true,items:msg.items.map(i=>({id:i.id,text:'译 '+i.text}))});
        }
        reply({ok:true});
      }
    };
  `);
  await evaluate(readFileSync(new URL('../content.js', import.meta.url), 'utf8'));
  assert.ok(await evaluate("action('pick-region',{paragraph:true,context:true}).then(r=>r.ok)"));
  await evaluate("initialConfig()");
  await new Promise(resolve=>setTimeout(resolve,180));
  assert.ok(await evaluate("openPicker() && requests.length===0"), '迟到的自动配置不能抢占手动选区');
  assert.ok(await evaluate("!visible('once')"), '首次注入时要求用户点选');
  await link();
  assert.ok(await evaluate("visible('once') && pickerRoot.textContent.includes('mock.invalid')"));
  await evaluate("settings.baseUrl='https://changed.invalid/v1'");
  await button('once');
  await until("!!q('#byok-banner')");
  assert.equal(await evaluate('requests.length'), 0, '接收方变化后不得发送');
  await evaluate("action('stop')");
  assert.ok(await evaluate("action('pick-region',{paragraph:true}).then(r=>r.ok)"));
  await link();
  assert.equal(await evaluate('requests.length'), 0);
  await button('once');
  await until("!!q('.byok-tr-wrapper')");
  assert.deepEqual(await evaluate('requests.flat()'), ['Only here']);
  await evaluate("action('stop')");
  assert.ok(await evaluate("!openPicker() && document.body.innerHTML===original"));

  await evaluate("requests.length=0; addEventListener('contextmenu', ev=>ev.preventDefault(), {once:true})");
  const point = await evaluate("center(q('span'))");
  for (const type of ['mousePressed','mouseReleased']) {
    await send('Input.dispatchMouseEvent', {type, ...point, button:'right', buttons:type==='mousePressed'?2:0, clickCount:1});
  }
  assert.ok(await evaluate("action('pick-region',{context:true}).then(r=>r.ok)"));
  assert.ok(await evaluate("visible('once') && requests.length===0"), '已注入页面右键只预选，仍需确认');
  await button('once');
  await until("!!q('.byok-tr-wrapper')");
  await evaluate(`q('p').outerHTML='<p><a href="#link"><span>Replacement</span></a></p>'`);
  await until("action('get-stats').then(r=>r.stats.regionMissing && !q('.byok-tr-wrapper'))");
  assert.deepEqual(await evaluate('requests.flat()'), ['Only here'], '仅本次不追踪同位置的新段落');
  await evaluate("action('stop')");
  assert.ok(await evaluate("!openPicker() && document.body.innerHTML===original.replace('Only here','Replacement')"));
  console.log('region-picker: 2 passed, 0 failed');
});
