/* 模拟 Medium 卡片和 Posthaven 博客。Chrome 运行真实内容脚本，模型和页面文字均为本机测试数据。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { withBrowser } from './ui-browser.mjs';

function fixture() {
  document.documentElement.lang = 'en';
  const listeners = [];
  const settings = {provider:'local', targetLang:'zh-CN', mode:'bilingual', maxCharsPerRequest:1800, concurrency:1};
  window.action = (type, data = {}) => new Promise(resolve => {
    for (const fn of listeners) fn({type:'byok:' + type, ...data}, {}, resolve);
  });
  window.sent = [];
  window.chrome ||= {};
  chrome.runtime = {
    onMessage:{addListener(fn) { listeners.push(fn); }},
    sendMessage(msg, cb) {
      if (msg.type === 'byok:page-config') return cb({ok:true,settings});
      if (msg.type === 'byok:begin-run') return cb({ok:true,runToken:'test'});
      cb({ok:true});
    }
  };
  Object.defineProperty(window,'Translator',{configurable:true,value:{
    availability:async ()=>'available',
    create:async ()=>({translate:async text=>{ sent.push(text); return '译文 ' + text; },destroy(){}})
  }});
  window.card = (id, extra='') => `<article data-testid="post-preview">
    <div><a class="story" href="#post-${id}">
      <h2>Story ${id} about designing reliable systems ${extra}</h2>
      <div><h3>Summary ${id} about building faster tools and measuring real results.</h3></div>
    </a></div>
    <a class="author" href="#author"><p>Author ${id}</p></a>
    <button>Member only</button>
  </article>`;
  window.grid = () => document.querySelector('#grid');
  window.count = el => el.querySelectorAll('.byok-tr-wrapper').length;
  window.start = async html => {
    await action('stop');
    sent.length = 0;
    document.body.innerHTML = html;
    window.scrollTo(0,0);
    window.initial = document.body.innerHTML;
    return (await action('start')).stats;
  };
}

const css = `
  #grid {display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:24px}
  .story {display:flex; flex-direction:column; text-decoration:none; color:inherit}
  .story h2,.story h3 {display:-webkit-box; -webkit-box-orient:vertical; overflow:hidden; margin:0}
  .story h2 {font:600 20px/24px sans-serif; -webkit-line-clamp:4; max-height:96px}
  .story h3 {font:16px/20px sans-serif; -webkit-line-clamp:2; max-height:40px}
`;

await withBrowser('article-list-test', async ({evaluate,until}) => {
  const read = file => readFileSync(new URL('../'+file,import.meta.url),'utf8');
  await evaluate('(' + fixture.toString() + ')()');
  await evaluate(`document.head.appendChild(document.createElement('style')).textContent=${JSON.stringify(css+read('content.css'))}`);
  await evaluate(read('lib/reading-rules.js'));
  await evaluate(read('content.js'));
  // 页面没有 main，最长的一张在屏外。移动端布局还保留一份隐藏副本。
  const stats = await evaluate(`start('<nav><p>Menu</p></nav><div hidden>'+card(0,'Hidden copy '.repeat(100))+'</div>' +
    '<p>Unrelated account info</p><div id="grid">'+card(1)+card(2)+card(3)+'</div>' +
    '<aside>'+card(4)+'</aside><div style="height:2200px"></div>'+card(5,'long '.repeat(50)))`);
  assert.equal(stats.pending, 2, '三张卡片仅编号不同，标题和摘要分别复用');
  await until('count(grid())===6');
  assert.deepEqual(await evaluate("sent.map(s=>s.split(' ').slice(0,2).join(' '))"),['Story ⟦1⟧','Summary ⟦1⟧']);
  assert.deepEqual(await evaluate("[...grid().querySelectorAll('.byok-tr-wrapper')].map(w=>w.textContent.split(' ').slice(1,3).join(' '))"),
    ['Story 1','Summary 1','Story 2','Summary 2','Story 3','Summary 3']);
  assert.equal(await evaluate('count(document)'),6);
  assert.ok(await evaluate(`[...grid().querySelectorAll('.byok-tr-wrapper')].every(el=>{
    const r=el.getBoundingClientRect(), link=el.closest('a.story');
    return link && r.height>0 && r.bottom<=link.getBoundingClientRect().bottom+1 &&
      document.elementFromPoint(r.x+5,r.y+5)?.closest('a')===link;
  })`),'标题译文和摘要译文必须可见，并保留卡片链接');
  assert.deepEqual(await evaluate('[grid().children.length, grid().scrollWidth<=grid().clientWidth]'),[3,true]);
  await evaluate("action('set-mode',{mode:'translation'})");
  assert.equal(await evaluate("grid().querySelectorAll('.byok-tr-source').length"),6);
  assert.ok(await evaluate(`[...grid().querySelectorAll('.byok-tr-wrapper')].every(el=>
    !el.closest('h2,h3') && el.getBoundingClientRect().height>0)`),'仅译文也不能被原有行数限制裁掉');
  await evaluate("action('set-mode',{mode:'bilingual'})");
  await sleep(300);
  assert.equal(await evaluate('sent.length'),2,'切换模式不能重复发送');
  await evaluate("action('stop')");
  assert.equal(await evaluate('document.body.innerHTML===initial'),true,'还原后保持网页结构');

  await evaluate(`start('<div id="grid">'+card(1)+card(2)+'</div><div style="height:2200px"></div>'+card(5))`);
  await until('count(grid())===4');
  await evaluate(`grid().insertAdjacentHTML('beforeend',card(3));grid().querySelector('h2').textContent='New story'`);
  await until("sent.includes('New story') && count(grid())===6");
  assert.equal(await evaluate("count(document)"),6);
  await evaluate(`document.querySelector('a[href="#post-5"]').scrollIntoView()`);
  await until("count(document)===8");
  assert.deepEqual(await evaluate("[...document.querySelectorAll('a[href=\"#post-5\"] .byok-tr-wrapper')].map(w=>w.textContent.split(' ')[2])"),['5','5']);
  assert.equal(await evaluate("sent.length"),3,'滚动时复用标题、摘要，另发改写后的标题');
  assert.equal(await evaluate("sent.some(s=>s.includes('Author'))"),false);

  // 单页网站打开文章时会直接替换列表，保留同一个 body。
  await evaluate(`document.body.innerHTML='<p>Account details</p><article><h1>Full story</h1><p>Article content</p></article>'`);
  await until("sent.includes('Article content') && count(document)===2");
  assert.equal(await evaluate("sent.includes('Account details')"),false);

  // 同样的标题和摘要结构没有站点标记时，仍按文章链接识别，排除旁边的普通段落。
  await evaluate(`start('<div id="grid">'+(card(1)+card(2)).replaceAll('data-testid="post-preview"','')+
    '</div><p>Account details</p>')`);
  await until('count(grid())===4');
  assert.equal(await evaluate('sent.length'),2);
  await evaluate("action('start',{scope:'full'})");
  await until("sent.includes('Account details')");
  assert.equal(await evaluate("sent.filter(s=>s.startsWith('Story')).length"),1);

  // Posthaven 的 #main 是 div。首篇只有短文和大图，最长的一篇远在屏外。
  const post = (id,title,body) => `<article class="post" id="entry-${id}">
    <header>
      <div class="post-title"><h2><a href="#read-${id}">${title}</a></h2></div>
      <p>Posted by Author ${id}</p>
    </header>
    <div class="post-body"><div class="posthaven-post-body">${body}</div></div>
    <footer><p>Subscribe by Email</p></footer>
  </article>`;
  const intro = 'A short note above a family photograph.';
  const next = 'A second entry with plain text inside a div and no paragraph tags.';
  const longText = 'Longer article content. '.repeat(60).trim();
  const blog = `<aside><p>Search the archive</p><button>Subscribe</button></aside>
    <div id="main">
      ${post(1,'',`<p>${intro}</p><img width="500" height="2200" alt="Photo"><button>Share this post</button>`)}
      <p>Account details between entries</p>
      ${post(2,'Second entry',next)}
      <div style="height:2200px"></div>
      ${post(3,'Long entry',`<p>${longText}</p>`)}
    </div>`;
  const first = await evaluate(`start(${JSON.stringify(blog)})`);
  assert.equal(first.pending,1,'首篇无标题时也应立即排入大图前的短段落');
  await until("count(document.querySelector('#entry-1 .post-body'))===1");
  assert.deepEqual(await evaluate('sent'),[intro],'不发送侧栏、作者、订阅、控件或屏外内容');
  await evaluate("document.querySelector('#entry-2').scrollIntoView()");
  await until("count(document.querySelector('#entry-2'))===2");
  assert.deepEqual(await evaluate('sent.slice().sort()'),[intro,'Second entry',next].sort(),
    '滚动后应翻译文章标题和纯 div 正文，跳过文章间的非正文内容');
  assert.equal(await evaluate("document.querySelector('#entry-2 h2 a').hash"),'#read-2');
  await evaluate("document.querySelector('#entry-3').scrollIntoView()");
  await until("count(document.querySelector('#entry-3'))===2");
  assert.deepEqual(await evaluate('sent.slice().sort()'),[intro,'Second entry',next,'Long entry',longText].sort());
  await evaluate("action('stop')");
  assert.equal(await evaluate('document.body.innerHTML===initial'),true,'还原后保留标题链接、图片和原文');

  const mixed = post(4,'Mixed post',next+'<br>'.repeat(45)+'<p>Embedded paragraph</p>');
  await evaluate(`start(${JSON.stringify('<div>'+mixed+post(5,'Later article','<ol><li>Steps in a list</li></ol>')+'</div>')})`);
  await until("sent.includes('Steps in a list')");
  assert.deepEqual(await evaluate('sent.slice().sort()'),[next,'Mixed post','Embedded paragraph','Later article','Steps in a list'].sort());

  // display:contents 的 main 自身没有尺寸，首段和正文在两个不同的子区域。
  await evaluate(`start('<main style="display:contents"><header><h1>Documentation</h1><p>Account</p></header>'+
    '<section><p>Opening summary</p></section><div><p>'+'Body text '.repeat(50)+'</p><p>More details</p></div></main>')`);
  await until("sent.includes('More details')");
  assert.deepEqual(await evaluate("sent.filter(t=>!t.startsWith('Body text')).sort()"),
    ['Documentation','More details','Opening summary']);

  await evaluate(`start('<div><p>Unrelated account text</p><div id="main"><h1>Table guide</h1>'+
    '<p>Table introduction</p><div class="notranslate"><table><tr><td>Code sample</td></tr></table></div></div>'+
    '<div><p>'+'Long menu '.repeat(45)+'</p><p>Menu details</p></div></div>')`);
  await until("sent.includes('Table introduction')");
  assert.deepEqual(await evaluate("sent.slice().sort()"),['Table guide','Table introduction']);

  // 紧凑的导航标签、滚动搜索词和屏幕阅读器专用内容不应被撑开。
  await evaluate(`start('<main><p>Visible copy</p><h2 style="position:absolute;width:1px;height:1px;overflow:hidden">Accessibility label</h2>'+
    '<a style="font-size:0" href="#home">Logo</a><nav><ul><li style="white-space:nowrap;overflow:hidden">Fixed tab</li></ul></nav>'+
    '<a style="display:flex;white-space:nowrap;overflow:hidden" href="#start">Start now</a></main>')`);
  await evaluate("action('start',{scope:'full'})");
  await until("sent.includes('Visible copy')");
  await sleep(300);
  assert.deepEqual(await evaluate("sent"),['Visible copy']);

  await evaluate(`start('<main><div id="overlay" style="position:absolute;display:flex;flex-direction:column;overflow:hidden;height:180px;width:300px">'+
    '<div style="display:flex;flex-direction:column"><h2>Feature overview</h2><p>Discover everything you can do with the latest release.</p></div></div></main>')`);
  await until("count(document)===2");
  assert.equal(await evaluate("getComputedStyle(document.querySelector('#overlay')).overflowY"),'auto');
  await evaluate("action('stop')");
  assert.equal(await evaluate("document.body.innerHTML===initial && getComputedStyle(document.querySelector('#overlay')).overflowY==='hidden'"),true);

  // 动画把未展示的内容平移到裁切区域之外。显示后才允许发送。
  await evaluate(`start('<main><p>Visible panel</p><div style="height:120px;overflow:hidden">'+
    '<div id="slide" style="transform:translateY(160px)"><p>Next panel</p></div></div></main>')`);
  await until("sent.includes('Visible panel')");
  assert.deepEqual(await evaluate("sent"),['Visible panel']);
  await evaluate("document.querySelector('#slide').style.transform='translateY(0)'");
  await until("count(document.querySelector('#slide'))===1");
  assert.deepEqual(await evaluate("sent"),['Visible panel','Next panel']);

  const comment = body => '<tr><td><div>Author name</div><div class="comment"><div class="commtext">'+
    body+'</div></div></td></tr>';
  const thread = '<table><tr><td>Site menu</td></tr>'+comment('First sentence<p>More details</p>')+
    comment('Short reply')+'<tr><td>Account info</td></tr></table>';
  await evaluate(`start(${JSON.stringify(thread)})`);
  await until("sent.includes('Short reply')");
  assert.deepEqual(await evaluate("sent.slice().sort()"),['First sentence','More details','Short reply']);
  assert.equal(await evaluate("document.querySelector('.commtext > .byok-tr-wrapper + p')?.textContent"),'More details');
  await evaluate("action('start',{scope:'full'})");
  await until("sent.includes('Site menu')");
  assert.equal(await evaluate("sent.filter(t=>t.includes('First sentence')).length"),1);
  await evaluate("action('stop')");
  assert.equal(await evaluate('document.body.innerHTML===initial'),true);
  const story = title => '<tr><td><span class="titleline"><a href="#story">'+title+'</a></span></td></tr>'+
    '<tr><td>Vote and comment</td></tr>';
  await evaluate(`start(${JSON.stringify('<table>'+story('Story one')+story('Story two')+'</table>')})`);
  await until("sent.length>=2");
  assert.deepEqual(await evaluate("sent"),['Story one','Story two']);
  const detail = 'Full article text. '.repeat(60).trim();
  await evaluate(`start('<article><h2>Full article</h2><p>'+${JSON.stringify(detail)}+'</p></article>'+card(1)+card(2))`);
  await until('sent.length>=2');
  assert.deepEqual(await evaluate('sent'),['Full article',detail],'文章详情页保持正文优先，排除推荐卡片');

  await evaluate(`start('<nav><p>Menu</p></nav>')`);
  assert.match(await evaluate("document.querySelector('#byok-chip').textContent"),/附近未找到正文/);
  assert.equal(await evaluate('sent.length'),0,'没有正文时不自行扩大范围');
  await evaluate("action('stop')");
  console.log('article-list-test: 15 passed, 0 failed');
});
