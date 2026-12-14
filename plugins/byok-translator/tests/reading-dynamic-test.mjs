/* 用合成页面和本机模拟的翻译服务验证发出的原文及动态回填。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { withBrowser } from './ui-browser.mjs';

function fixture() {
  const settings = {provider:'custom', baseUrl:'https://mock.invalid/v1', model:'test',
    targetLang:'zh-CN', mode:'bilingual', maxCharsPerRequest:1800, concurrency:1};
  let listener;
  window.sent = [];
  window.q = selector => document.querySelector(selector);
  window.action = type => new Promise(resolve => listener({type:'byok:' + type}, {}, resolve));
  window.chrome ||= {};
  chrome.runtime = {
    onMessage:{addListener(fn) { listener = fn; }},
    sendMessage(msg, reply) {
      if (msg.type === 'byok:page-config') return reply({ok:true, settings});
      if (msg.type === 'byok:begin-run') return reply({ok:true, runToken:'test', reading:window.reading});
      if (msg.type === 'byok:memory-read') {
        window.lookup=msg.texts;
        if (q('#stale')) q('#stale').hidden=true;
        return reply({ok:true,hits:msg.texts.map(t=>t==='Stored'?'已有译文':null)});
      }
      if (msg.type === 'byok:memory-write') window.writes=msg.texts;
      if (msg.type === 'byok:translate') {
        window.hitRendered=!!q('.byok-tr-wrapper');
        sent.push(...msg.items.map(item => item.text));
        return reply({ok:true, items:msg.items.map(({id,text}) => ({id, text:'译 ' + text}))});
      }
      reply({ok:true});
    }
  };
  window.start = async (html, rule) => {
    await action('stop');
    window.reading = rule;
    sent.length = 0;
    document.body.innerHTML = html;
    return action('start');
  };
}

await withBrowser('reading-dynamic', async ({evaluate, send, until}) => {
  const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  async function boot(hostname) {
    await send('Page.navigate', {url:'data:text/html,<title>' + hostname + '</title><main></main>'});
    await until('document.title === ' + JSON.stringify(hostname) + ' && !!document.body');
    await evaluate('(' + fixture.toString() + ')()');
    await evaluate(read('lib/sensitive-text.js'));
    await evaluate('document.head.appendChild(document.createElement("style")).textContent=' + JSON.stringify(read('content.css')));
    await evaluate('((location) => {' + read('lib/reading-rules.js') + '})(' + JSON.stringify({hostname}) + ')');
    await evaluate(read('content.js'));
  }
  const start = (html, rule={}) => evaluate('start(' + JSON.stringify(html) + ',' + JSON.stringify(rule) + ')');
  const actual = {}, expected = {};
  async function check(name, ...texts) {
    // 等待合并扫描和发送定时器。只捕获请求，不把测试文字发给真实引擎。
    await sleep(400);
    actual[name] = await evaluate('sent.slice().sort()');
    expected[name] = texts.sort();
  }

  await boot('example.org');
  await start('<main><p>Stored</p><p>New line</p><p id="stale">Hide during lookup</p></main>',{days:7});
  await check('查库后隐藏的节点不会发送，命中段也不重发','New line');
  assert.deepEqual(await evaluate('window.lookup'),['Stored','New line','Hide during lookup']);
  assert.deepEqual(await evaluate('window.writes'),['New line']);
  assert.equal(await evaluate("action('get-stats').then(r=>r.stats.memoryHits)"),1);
  assert.equal(await evaluate("q('.byok-tr-wrapper').innerText"),'已有译文');
  assert.equal(await evaluate('window.hitRendered'),true,'命中译文无需等待其他段的网络回复');
  await start('<main><p>Use password=<code>abcdefg</code></p><p>Read <code>demo()</code> now</p></main>',{days:7});
  await sleep(400);
  assert.deepEqual(await evaluate('window.lookup'),['Read ⟦1⟧ now']);
  assert.deepEqual(await evaluate('window.writes'),['Read ⟦1⟧ now']);
  await start(`<main>
    <div style="max-height:0;overflow:hidden"><p>Collapsed</p></div>
    <p style="position:absolute;left:-9999px">Offscreen</p>
    <p>Visible <span style="position:absolute;left:-10000px">Private</span>
      <span style="display:inline-block;overflow:hidden;height:0">Clipped</span>
      <span style="font-size:0">Hidden font</span>
      <span style="display:inline-block;height:20px;overflow:hidden">
        <span style="display:block;transform:translateY(140px)">Hidden slide</span>
      </span> text</p>
    <div style="font-size:0"><p style="font-size:16px">Visible child</p></div>
  </main>`);
  await check('折叠和裁切的行内文字不随父段外发', 'Visible text', 'Visible child');

  await evaluate(`start('<main><div role="searchbox"><p>Query</p></div><p id="queued">Draft</p>' +
    '<p>Keep <span role="TEXTBOX">Private</span><span role="textbox searchbox">Secret</span>reading</p></main>')
    .then(() => q('#queued').setAttribute('role','searchbox'))`);
  await check('自定义编辑框和入队后切换角色的段落不发送', 'Keep reading');

  await start('<main><p id="blank"></p><p><span hidden>Revealed</span></p><p>First</p></main>');
  await until("sent.includes('First')");
  await evaluate(`q('#blank').innerHTML='<span>New inline text</span>';q('span[hidden]').hidden=false`);
  await check('新增或显示行内元素时重扫空段落', 'First', 'New inline text', 'Revealed');

  await start(`<main><p>Account information</p>
    <article data-testid="post-preview"><a href="#read"><h2>Title</h2><p>Summary</p></a>
      <article><h3>Author bio</h3></article></article><p>Subscribe</p>
    <article data-testid="post-preview"><a href="#more"><h2>Next</h2><p>More</p></a></article></main>`);
  await check('主栏有卡片时跳过账号、订阅与嵌套作者卡', 'Title', 'Summary', 'Next', 'More');

  await start(`<article data-testid="post-preview"><a style="display:block" href="#read">
    <h2 style="display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:1;overflow:hidden">Story</h2>
  </a></article>`);
  await until("!!q('.byok-tr-wrapper')");
  await evaluate("window.titleWrapper=q('.byok-tr-wrapper');action('toggle-mode')");
  await check('限行标题在仅译文模式不重复发送', 'Story');
  assert.equal(await evaluate("titleWrapper.isConnected && titleWrapper.innerText"), '译 Story', '仅译文模式下不能反复销毁和重建限行标题译文');

  await start(`<div id="posts"><article class="post"><div class="post-body">Short caption<img></div>
    <div>Author name</div></article><article class="post"><p>Next post</p></article></div>`);
  await check('博客图前短句不受普通 div 的长度限制', 'Short caption', 'Next post');
  await evaluate(`q('#posts').innerHTML='<p>Account</p><article><h1>Title</h1><p>Detail</p></article>'`);
  await check('列表容器保留时重选详情正文', 'Short caption', 'Next post', 'Title', 'Detail');

  for (const fixed of [false, true]) {
    await start('<main class="content"><p>First panel</p></main>', fixed ? {include:'main.content'} : {});
    await until("sent.includes('First panel')");
    await evaluate(`q('main').hidden=true;document.body.insertAdjacentHTML('beforeend','<main><p>Next panel</p></main>')`);
    if (fixed) await check('指定的区域隐藏后不扩展', 'First panel');
    else await check('旧主栏保留并隐藏时切到新主栏', 'First panel', 'Next panel');
  }
  await evaluate("action('stop')");

  for (const host of ['chatgpt.com', 'claude.ai']) {
    await boot(host);
    const role = host === 'claude.ai' ? 'class="font-claude-response"' : 'data-message-author-role="assistant"';
    await start(`<main data-is-streaming="false">
      <div ${role}><p>Unfinished</p></div>
      <div data-turn="assistant" data-turn-status="streaming"><div ${role}><p>Partial</p></div>
        <button data-testid="copy-turn-action-button"></button></div>
      <div data-turn="assistant" data-turn-status="finished"><div ${role}><p>Final answer<span data-turn="system">Unknown</span></p></div>
        <span id="status" data-is-streaming="true"></span></div>
      <div data-turn="assistant"><div ${role}><p>Busy</p></div><span aria-busy="true"></span>
        <button data-testid="copy-turn-action-button"></button></div>
    </main>`);
    await check(host + ' 其他容器的结束标志和复制按钮不能提前放行');
    await evaluate("q('#status').dataset.isStreaming='false'");
    await check(host + ' 同轮兄弟标记改变后只翻译完成的回答', 'Final answer');
    await evaluate("action('stop')");
  }
  assert.deepEqual(actual, expected);
  console.log('reading-dynamic passed');
});
