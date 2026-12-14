/* 用同一套网页脚本检查正文、手动区域、流式消息和撤销。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { findResidualSecrets, maskText, restoreText } from '../lib/privacy.js';
import { withBrowser } from './ui-browser.mjs';

function fixture() {
  const listeners = [];
  const settings = {provider:'custom', baseUrl:'https://mock.invalid/v1', model:'test', targetLang:'zh-CN',
    mode:'bilingual', maxCharsPerRequest:1800, concurrency:1};
  window.sent = [];
  window.action = (type, data = {}) => new Promise(resolve => {
    for (const fn of listeners) fn({type:'byok:' + type, ...data}, {}, resolve);
  });
  window.chrome ||= {};
  chrome.runtime = {
    onMessage:{ addListener(fn) { listeners.push(fn); } },
    sendMessage(msg, cb) {
      if (msg.type === 'byok:page-config') return cb({ok:true,settings,reading:window.reading});
      if (msg.type === 'byok:begin-run') return cb({ok:true, runToken:crypto.randomUUID?.() || 'test', reading:window.reading});
      if (msg.type === 'byok:translate') {
        sent.push(...msg.items.map(i=>i.text));
        const finish = () => cb({ok:true,items:msg.items.filter(i=>![window.fail].flat().includes(i.text))
          .map(i=>({id:i.id,text:window.translate?.(i.text) ?? '译 ' + i.text}))});
        if (window.defer) return window.reply = finish;
        return finish();
      }
      cb({ok:true});
    }
  };
  window.start = async (html, reading={}, scope='main') => {
    await action('stop');
    window.reading = reading;
    sent.length = 0;
    document.body.innerHTML = html;
    window.initial = document.body.innerHTML;
    return (await action('start',{scope})).stats;
  };
  window.q = s=>document.querySelector(s);
  window.count = ()=>document.querySelectorAll('.byok-tr-wrapper').length;
}

await withBrowser('reading-rules', async ({evaluate:run,until,send}) => {
  const evaluate = async expr => {
    try { return await run(expr); }
    catch (error) { console.error('Expression:',expr.slice(0,90)); throw error; }
  };
  const read = file => readFileSync(new URL('../'+file,import.meta.url),'utf8');
  await evaluate('(' + fixture.toString() + ')()');
  const rules = read('lib/reading-rules.js');
  await evaluate(rules);
  // 仅在此测试页开放缓存，直接核对键和值都只含编号。
  await evaluate(read('content.js').replace('cache: new Map()', 'cache: window.pageCache = new Map()'));
  const start = (html, rule={}, scope='main') => evaluate('start(' + [html,rule,scope].map(v=>JSON.stringify(v)).join(',') + ')');
  await evaluate("window.byokRegionPicker={start(options){window.picker=options},stop(){}}");
  // 同文异码只发送一次。缓存和页面修复都按当前节点重新取值。
  await start('<main><p>Run <code>demo(a)</code> now</p><p>Run <code>demo(b)</code> now</p></main>');
  await until('count()===2');
  const sent = await evaluate('sent');
  assert.equal(sent.length,1);
  assert.ok(sent[0].includes('⟦1⟧'),sent[0]);
  assert.equal(sent[0],'Run ⟦1⟧ now');
  const output = "[...document.querySelectorAll('.byok-tr-wrapper')].map(w=>w.textContent)";
  assert.deepEqual(await evaluate(output),['译 Run demo(a) now','译 Run demo(b) now']);
  await evaluate("q('code').firstChild.data='demo(c)'; q('main').insertAdjacentHTML('beforeend','<p>Run <code>demo(d)</code> now</p>')");
  await until("count()===3 && q('.byok-tr-wrapper').textContent.includes('demo(c)')");
  assert.deepEqual(await evaluate(output),['译 Run demo(c) now','译 Run demo(b) now','译 Run demo(d) now']);
  assert.deepEqual(await evaluate('sent'),sent);
  assert.deepEqual(await evaluate('[...pageCache.values()]'),['译 Run ⟦1⟧ now']);
  assert.equal(await evaluate("[...pageCache.keys()].some(k=>k.includes('demo'))"),false);
  await evaluate("q('.byok-tr-wrapper').firstChild.data='Overwritten'");
  await until("q('.byok-tr-wrapper').textContent==='译 Run demo(c) now'");
  assert.deepEqual(await evaluate('sent'),sent);
  await evaluate("action('stop')");
  assert.equal(await evaluate("q('code').textContent"),'demo(c)');

  const pieces = String.raw`Visit https://demo.test/doc2?q=45, open /opt/v3/report42.pdf or C:\docs\r9.txt for -12.50% and 1,234.00 with $x^2 + y$ or \(z_3\).`;
  await start('<main><p>' + pieces + '</p><p>Use <code>demo(2)</code> and <em>42</em> with {{TERM_7}} and {{EMAIL_2}}.</p></main>');
  await until('count()===2');
  assert.deepEqual(await evaluate('sent'),[
    'Visit ⟦1⟧, open ⟦2⟧ or ⟦3⟧ for ⟦4⟧ and ⟦5⟧ with ⟦6⟧ or ⟦7⟧.',
    'Use ⟦1⟧ and ⟦2⟧ with {{TERM_7}} and {{EMAIL_2}}.'
  ]);
  assert.deepEqual(await evaluate(output),['译 '+pieces, '译 Use demo(2) and 42 with {{TERM_7}} and {{EMAIL_2}}.']);
  await evaluate("action('set-mode',{mode:'translation'})");
  assert.ok(await evaluate("!!q('p .byok-tr-source')"),'纯文本中的编号不妨碍切换为仅译文');
  await evaluate("action('stop')");
  assert.equal(await evaluate('document.body.innerHTML===initial'),true);

  const more = String.raw`See docs.example.org/handbook/5, "C:\Program Files\app\v8.bin", then GPT-4 and v2.1.`;
  await start('<main><p>'+more+'</p><p>Calculate <span class="math inline">f(x) = 2x</span> twice.</p></main>');
  await until('count()===2');
  assert.deepEqual(await evaluate('sent'),['See ⟦1⟧, "⟦2⟧", then GPT-4 and v2.1.','Calculate ⟦1⟧ twice.']);
  assert.deepEqual(await evaluate(output),['译 '+more, '译 Calculate f(x) = 2x twice.']);

  // 片段若在网页里被切开，后台可能已经识别不出残留。直接核对最终请求中的完整字段。
  const privacy = [
    ['My number is 139 1234-5678', 'My number is {{PHONE_1}}'],
    ['Contact alice@www.site.org now.', 'Contact {{EMAIL_1}} now.'],
    ['Write to reader@example.org.', 'Write to {{EMAIL_1}}.'],
    ['Email １２３＠www.site.org or ｒｅａｄｅｒ＠ｅｘａｍｐｌｅ．ｏｒｇ.', 'Email {{EMAIL_1}} or {{EMAIL_2}}.'],
    ['Call +86 138-1234 5678 or １３９ 1234－５６７８.', 'Call +86 {{PHONE_1}} or {{PHONE_2}}.'],
    ['Use card 6222 0212-3456 7890 today.', 'Use card {{CARD_1}} today.'],
    ['Check ４１１１-1111 1111－１１１１ and 192.168.0.1.', 'Check {{CARD_1}} and {{IP_2}}.'],
    ['Desk 0311 87654321, room 42.', 'Desk {{TEL_1}}, room ⟦1⟧.'],
    ['Check token=a:1234 or ＰＷＤ：b:1234 and 密钥：c:5678', 'Check token={{SECRET_1}} or ＰＷＤ：{{SECRET_2}} and 密钥：{{SECRET_3}}'],
    ['Compare 2023 2024 2025 now.', 'Compare ⟦1⟧ ⟦2⟧ ⟦3⟧ now.'],
    ['Save path:/Users/Alice/private/config.json then retry.', 'Save path:⟦1⟧ then retry.']
  ];
  await start('<main>'+privacy.map(([source])=>'<p>'+source+'</p>').join('')+'</main>');
  await until('count()==='+privacy.length);
  const extracted = await evaluate('sent');
  assert.deepEqual(await evaluate(output),privacy.map(([source])=>'译 '+source));
  const masked = extracted.map(source => {
    const {text,map} = maskText(source);
    assert.equal(restoreText(text,map),source);
    assert.deepEqual(findResidualSecrets(text),[]);
    return text;
  });
  assert.deepEqual(masked,privacy.map(([,expected])=>expected));

  const longUrl = 'https://demo.test/' + '?'.repeat(5800) + 'end';
  await start('<main><p>Visit '+longUrl+'.</p></main>');
  await until('count()===1');
  assert.deepEqual(await evaluate('sent'),['Visit ⟦1⟧.']);
  assert.deepEqual(await evaluate(output),['译 Visit '+longUrl+'.']);

  await evaluate("window.translate=t=>t.startsWith('Move')?'先 ⟦2⟧ 再 ⟦1⟧':'译 '+t");
  await start('<main><p>Move <code>&lt;img&gt;  raw</code> then <code>demo(1)</code>.</p>' +
    '<p>Skip <code hidden>private(a)</code><code style="font-size:0">private(b)</code>' +
    '<code style="display:block">private(c)</code><code><span>private(d)</span></code>' +
    '<code translate="no">private(e)</code><code style="opacity:0">private(f)</code>' +
    '<code class="comments">private(g)</code><code>allowed</code>.</p><pre><code>block()</code></pre>' +
    '<p>Literal ⟦1⟧ <code>demo(b)</code></p><p>Literal ⟦2⟧</p></main>',{exclude:['code.comments']});
  await until('count()===2');
  assert.deepEqual(await evaluate('sent'),['Move ⟦1⟧ then ⟦2⟧.','Skip ⟦1⟧.']);
  assert.deepEqual(await evaluate(output),['先 demo(1) 再 <img>  raw','译 Skip allowed.']);
  assert.equal(await evaluate("!!q('img')"),false);

  // 逐段拒绝漏号、多号、重复、伪造和残缺编号。禁止缓存、重发裸码或覆盖原文。
  await evaluate("window.translate=t=>({Lost:'丢失',More:'⟦1⟧⟦2⟧',Twice:'⟦1⟧⟦1⟧',Fake:'⟦1⟧',Broken:'⟦1⟧⟦x⟧'})[t.split(' ')[0]]");
  await start('<main>'+['Lost','More','Twice','Broken'].map(t=>'<p>'+t+' <code>private()</code></p>').join('')+
    '<p>Fake extra</p><p>Okay</p></main>');
  await until("document.querySelectorAll('[data-byok-error]').length===5");
  assert.deepEqual(await evaluate(output),['译 Okay']);
  assert.deepEqual(await evaluate('[...pageCache.values()]'),['译 Okay']);
  assert.deepEqual(await evaluate('sent'),['Lost ⟦1⟧','More ⟦1⟧','Twice ⟦1⟧','Broken ⟦1⟧','Fake extra','Okay']);
  await evaluate("window.translate=null;action('retry-failed')");
  await until('count()===6');
  assert.equal(await evaluate('sent.length'),11);
  assert.equal(await evaluate("sent.some(t=>t.includes('private'))"),false);
  await evaluate("action('stop')");

  // 选中单段后页面只改了代码，原有授权不能延伸到新内容。
  await evaluate("sent.length=0;document.body.innerHTML='<main><p>Run <code>old()</code> now</p></main>';action('pick-region',{paragraph:true})");
  await evaluate("picker.onSelect({element:q('p'),action:'once'}).then(()=>q('code').textContent='changed()')");
  await sleep(350);
  assert.deepEqual(await evaluate('sent'),[]);
  assert.equal(await evaluate('count()'),0);
  // 区域首次遇到旧规则失效时，允许重新选择区域。
  const paused = await start('<article><p>Select again</p></article><article><p>Not chosen</p></article>',{include:'article'});
  assert.equal(paused.regionMissing,true);
  await evaluate("action('pick-region',{expectedUrl:location.href})");
  await evaluate("picker.onSelect({element:q('article'),action:'once'})");
  await until('count()===1');
  assert.deepEqual(await evaluate('sent'),['Select again']);
  const card = n => '<article data-testid="post-preview"><p>Author ' + n + '</p>' +
    '<div><a href="#read"><h2>Title ' + n + '</h2><div><p>Summary ' + n + '</p></div></a></div></article>';
  await start('<div hidden>' + card('hidden'.repeat(60)) + '</div>' + card('one') + card('two'));
  await until('count()===4');
  assert.deepEqual(await evaluate('sent'),['Title one','Summary one','Title two','Summary two']);
  await start('<div><article class="post"><div class="post-body"><p>Photo caption</p><img></div></article>' +
    '<p>Subscribe</p><article class="post"><p>Another article</p></article></div>');
  await until('count()===2');
  assert.deepEqual(await evaluate('sent'),['Photo caption','Another article']);
  await start('<main><p aria-busy="true">Streaming content</p><form><p>Draft</p></form>' +
    '<p hidden>Hidden</p><p id="draft">Becomes editable</p></main>');
  await evaluate("q('#draft').contentEditable='true'");
  await sleep(300);
  assert.deepEqual(await evaluate('sent'),[]);
  await evaluate("q('p').textContent='Final answer'; q('p').removeAttribute('aria-busy')");
  await until('count()===1');
  assert.deepEqual(await evaluate('sent'),['Final answer']);
  await evaluate("q('p').setAttribute('aria-busy','true')");
  await until('count()===0');
  await evaluate('window.defer=true');
  await start('<main><p>Old text</p></main>');
  await until('!!window.reply');
  await evaluate("q('p').textContent='Recycled'; window.defer=false; reply()");
  await until('count()===1');
  assert.equal(await evaluate("q('.byok-tr-wrapper').textContent"),'译 Recycled');
  await evaluate("action('stop')");
  await evaluate(`document.body.innerHTML='<main><p>Outside</p><aside><p>Only here</p></aside></main>';`);
  const opened = await evaluate("action('pick-region',{expectedUrl:location.href})");
  assert.equal(opened.ok,true);
  await evaluate('sent.length=0');
  assert.equal(await evaluate("picker.isAllowed(q('aside'))"),true);
  await evaluate("picker.onSelect({element:q('aside'),action:'once'})");
  await until('count()===1');
  assert.deepEqual(await evaluate('sent'),['Only here']);
  await evaluate("q('aside').outerHTML='<aside><p>Replacement</p></aside>'");
  await sleep(350);
  assert.deepEqual(await evaluate('sent'),['Only here']);
  assert.equal(await evaluate("action('get-stats').then(r=>r.stats.regionMissing)"),true);
  await evaluate("window.fail='Retry me'");
  await start('<main><p>Success</p><p>Retry me</p></main>');
  await until('count()===1 && !!q("[data-byok-error]")');
  await evaluate("window.fail=null;action('retry-failed')");
  await until('count()===2');
  assert.deepEqual(await evaluate('sent'),['Success','Retry me','Retry me']);
  assert.equal(await evaluate("action('get-stats').then(r=>r.stats.failed)"),0);
  // 嵌套列表中，父项和子段落可能分别成功或失败。右键只重试落点所属段落。
  const retryAt = async selector => {
    const point = await evaluate(`(() => {
      addEventListener('contextmenu', e=>e.preventDefault(), {once:true});
      const r = q('${selector}').getBoundingClientRect();
      return {x:r.left+4, y:r.top+4};
    })()`);
    for (const type of ['mousePressed','mouseReleased']) {
      await send('Input.dispatchMouseEvent',{type,...point,button:'right',buttons:type==='mousePressed'?2:0,clickCount:1});
    }
    return evaluate("action('retry-failed',{context:true})");
  };
  const nested = '<main><ul><li>First point<p>Second point</p><div class="comments">Private</div></li></ul></main>';
  await evaluate("window.fail=['First point','Second point']");
  await start(nested,{exclude:['div.comments']});
  await until('document.querySelectorAll("[data-byok-error]").length===2');
  await evaluate("window.fail=null;sent.length=0");
  assert.equal((await retryAt('li p')).ok,true);
  await until('count()===1');
  assert.deepEqual(await evaluate('sent'),['Second point']);
  assert.equal((await retryAt('li p')).ok,false);
  assert.equal((await retryAt('li .comments')).ok,false);
  assert.deepEqual(await evaluate('sent'),['Second point']);
  await evaluate("action('stop')");
  await evaluate(`sent.length=0; document.body.innerHTML='<ul><li>Keep <div class="comments">Private</div>me</li></ul>';
    action('pick-region',{paragraph:true})`);
  await evaluate("picker.onSelect({element:q('li'),action:'once'})");
  await sleep(320);
  assert.deepEqual(await evaluate('sent'),['Keep me']);
  await evaluate("action('stop')");
  await evaluate(`sent.length=0; document.body.innerHTML='<div><a href="#link">Only here</a></div>';
    action('pick-region',{paragraph:true})`);
  assert.ok(await evaluate("picker.isAllowed(q('a'))"),'单独选择链接时不应被父容器吞掉');
  await evaluate("picker.onSelect({element:q('a'),action:'once'})");
  await until('count()===1');
  assert.deepEqual(await evaluate('sent'),['Only here']);
  await evaluate("action('start',{scope:'full'})");
  await sleep(350);
  assert.equal(await evaluate('count()'),1);
  assert.deepEqual(await evaluate('sent'),['Only here']);
  await evaluate("action('stop')");
  await start('<main><p>Visible<span style="clip-path:inset(50%)">Hidden</span></p><p style="position:absolute;clip:rect(0,0,0,0)">Clipped</p>' +
    '<p style="clip-path:inset(100%)">Invisible</p><p style="clip-path:inset(0 80% 0 20%)">Private</p></main>');
  await until('count()>=1');
  assert.deepEqual(await evaluate('sent'),['Visible']);
  await evaluate("action('stop')");
  // 原链接、文本节点、焦点和监听器在切换显示方式及还原后仍应保持。
  await start('<main><p><a href="#keep">Read more</a></p><p>Another point</p><pre><code>Private code</code></pre></main>');
  await evaluate(`
    window.linkBefore=q('a');
    window.sourceBefore=q('p:nth-child(2)').firstChild;
    window.clicks=0;
    linkBefore.addEventListener('click',e=>{e.preventDefault();clicks++});
    linkBefore.focus()
  `);
  await until('count()===2');
  for (const mode of ['translation','hover','bilingual']) {
    await evaluate("action('set-mode',{mode:'"+mode+"'})");
    assert.ok(await evaluate('document.activeElement===linkBefore'));
  }
  await evaluate("action('stop')");
  assert.ok(await evaluate("document.activeElement===linkBefore && q('a')===linkBefore && q('p:nth-child(2)').firstChild===sourceBefore"));
  await evaluate("q('a').click()");
  assert.equal(await evaluate('clicks'),1);
  assert.deepEqual(await evaluate('sent'),['Read more','Another point']);
  const html = '<main><p>Outside</p></main><aside><section class="content">' +
    '<div>Short description</div><ul><li>Keep <div class="comments">Private</div>me</li></ul>' +
    '<form><p>Form contents</p></form><p contenteditable>Draft</p><p hidden>Hidden</p>' +
    '<p class="comments">Private paragraph</p><p translate="no">Do not translate</p>' +
    '</section></aside>';
  const rule = {include:'section.content', exclude:['p.comments','div.comments']};
  await start(html, rule);
  await until('count()===2');
  assert.deepEqual(await evaluate('sent'),['Short description','Keep me']);
  await evaluate("action('start',{scope:'full'})");
  await until("sent.includes('Outside')");
  assert.equal(await evaluate("sent.filter(t=>t==='Keep me').length"),1,'区域扩展到全页不重发');
  assert.equal(await evaluate("sent.some(t=>/Private|Draft|Hidden|Form contents/.test(t))"),false);
  await evaluate("action('stop')");
  assert.ok(await evaluate('document.body.innerHTML===initial'));
  for (const markup of [html.replace('content','old'), html + '<section class="content"><p>Other</p></section>']) {
    const stats = await start(markup,rule);
    assert.equal(stats.regionMissing,true);
    await sleep(220);
    assert.deepEqual(await evaluate('sent'),[]);
  }
  await evaluate("const tool=document.createElement('div');document.documentElement.append(tool)");
  await start('<div>One text block</div>',{include:'div'});
  await until('count()===1');
  assert.deepEqual(await evaluate('sent'),['One text block']);
  await evaluate("tool.remove()");
  for (const mode of ['bilingual','translation']) {
    await start('<main><p>Original panel</p></main>');
    await until('count()===1');
    await evaluate("action('set-mode',{mode:'"+mode+"'})");
    await evaluate("q('main').replaceWith(q('main').cloneNode(true))");
    await sleep(550);
    assert.equal(await evaluate('count()'),1,'框架克隆的标记不能重复渲染');
    await evaluate("action('stop')");
    assert.equal(await evaluate("document.body.innerHTML"),'<main><p>Original panel</p></main>');
  }
  await start(html,rule);
  await until('count()===2');
  await evaluate("q('aside').insertAdjacentHTML('beforeend','<section class=content><p>Ambiguous</p></section>')");
  await until('count()===0');
  assert.equal(await evaluate("action('get-stats').then(r=>r.stats.regionMissing)"),true);
  assert.deepEqual(await evaluate("sent"),['Short description','Keep me']);
  await evaluate("action('stop')");
  for (const domain of ['chatgpt.com','claude.ai']) {
    await send('Page.navigate',{url:'data:text/html,<title>'+domain+'</title><main></main>#'+domain});
    await until('location.hash==="#'+domain+'" && !!document.body');
    await evaluate('(' + fixture.toString() + ')()');
    await evaluate(rules.replaceAll('location.hostname',JSON.stringify(domain)));
    await evaluate(read('content.js'));
    const role = domain==='claude.ai' ? 'class="font-claude-response"' : 'data-message-author-role="assistant"';
    await start('<main><div data-message-author-role="user" data-is-streaming="false"><p>My question</p></div>' +
      '<div data-is-streaming="false"><p>Unknown</p></div><div '+role+'><p>Still typing</p></div>' +
      '<div id="response" '+role+' data-is-streaming="true"><p>Partial</p></div></main>',{},'full');
    await sleep(260);
    assert.deepEqual(await evaluate('sent'),[]);
    await evaluate("q('#response p').textContent='Final answer';q('#response').dataset.isStreaming='false'");
    await until('count()===1');
    assert.deepEqual(await evaluate('sent'),['Final answer']);
    await evaluate("q('#response').dataset.isStreaming='true'");
    await until('count()===0');
    await evaluate("action('stop')");
  }
  console.log('reading-rules passed');
});
