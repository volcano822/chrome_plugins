import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
const fixturePath = join(pluginRoot, 'tests/fixtures/github-main.html');
const contentCss = readFileSync(join(pluginRoot, 'content.css'));
const contentJs = ['lib/reading-rules.js', 'content.js'].map(file => readFileSync(join(pluginRoot, file), 'utf8')).join('\n');

function chromePath() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);
  return candidates.find((file) => existsSync(file));
}

const chrome = chromePath();
if (!chrome) {
  console.log('content-layout-test: skipped (Chrome not found)');
  process.exit(0);
}
if (typeof WebSocket !== 'function') {
  console.log('content-layout-test: skipped (Node WebSocket unavailable)');
  process.exit(0);
}

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/tests/fixtures/github-main.html' || url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(readFileSync(fixturePath));
    return;
  }
  if (url.pathname === '/content.css') {
    res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
    res.end(contentCss);
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const sitePort = server.address().port;

const debugPort = 9300 + Math.floor(Math.random() * 400);
const profile = mkdtempSync(join(tmpdir(), 'byok-content-layout-'));
const launchLog = [];
const child = spawn(chrome, [
  '--headless=new',
  `--remote-debugging-port=${debugPort}`,
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--window-size=1200,1800',
  'about:blank'
], { stdio: ['ignore', 'ignore', 'pipe'] });
child.stderr.setEncoding('utf8').on('data', (chunk) => {
  launchLog.push(chunk);
  if (launchLog.length > 60) launchLog.shift();
});
child.on('error', (err) => launchLog.push('spawn error: ' + err.message + '\n'));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
try {
  // CI 冷启动可能明显慢于本机，给 30 秒窗口；仍起不来就跳过，与其它 UI 测试「Chrome 不可用即跳过」的约定一致。
  let version = null;
  const deadline = Date.now() + 30000;
  while (!version && Date.now() < deadline) {
    try {
      version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
    } catch {
      await sleep(200);
    }
  }
  if (!version) {
    console.log('content-layout-test: skipped (Chrome DevTools 未在 30 秒内启动)');
    const tail = launchLog.join('').split('\n').filter(Boolean).slice(-12).join('\n');
    if (tail) console.log('chrome: ' + tail);
    child.kill('SIGKILL');
    server.close();
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* 跳过时清理失败不影响结果 */ }
    process.exit(0);
  }

  const target = await (await fetch(
    `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent('about:blank')}`,
    { method: 'PUT' }
  )).json();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  let id = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const messageId = ++id;
    pending.set(messageId, { resolve, reject });
    ws.send(JSON.stringify({ id: messageId, method, params }));
  });

  const stub = `(() => {
    const settings = window.settings = {
      provider: 'openai', baseUrl: 'https://example.invalid/v1', model: 'fixture-model', targetLang: 'zh-CN', mode: 'bilingual',
      maxCharsPerRequest: 1800, concurrency: 2, pageCharBudget: 120000
    };
    const listeners = [];
    let run = 0;
    window.action = (type, options = {}) => new Promise(resolve => {
      for (const listener of listeners) listener({ type: 'byok:' + type, ...options }, {}, resolve);
    });
    window.sent = [];
    window.localLogs = [];
    window.chrome = {
      runtime: {
        lastError: null,
        onMessage: { addListener(fn) { listeners.push(fn); } },
        sendMessage(message, callback) {
          if (message.type === 'byok:debug-local') localLogs.push(message);
          if (message.type === 'byok:translate') sent.push(...message.items.map(item => item.text));
          setTimeout(() => {
            if (message.type === 'byok:page-config') {
              callback({ ok: true, auto: true, hasKey: true, permissionOk: true, settings: {...settings}, providerLabel: 'fixture', classic: false });
            } else if (message.type === 'byok:begin-run') {
              window.begin = message;
              callback({ ok: true, runToken: 'fixture-' + (++run) });
            } else if (message.type === 'byok:translate') {
              callback({ ok: true, items: message.items.filter(i => i.text !== 'Missing translation')
                .map((item) => ({ id: item.id, text: '译：' + item.text })) });
            } else {
              callback({ ok: true });
            }
          }, message.type === 'byok:translate' ? window.delay || 0 : 0);
        }
      }
    };
  })();`;

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: stub });
  await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 1800, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `http://127.0.0.1:${sitePort}/tests/fixtures/github-main.html` });
  await sleep(600);
  const injected = await send('Runtime.evaluate', { expression: contentJs, awaitPromise: true, returnByValue: true });
  assert.equal(injected.exceptionDetails, undefined, 'content.js 注入时不应抛错');
  await sleep(1400);

  const result = await send('Runtime.evaluate', {
    expression: `(() => {
      const wrapCount = (selector) => {
        const el = document.querySelector(selector);
        return el ? el.querySelectorAll('.byok-tr-wrapper').length : -1;
      };
      const article = document.querySelector('#readme');
      const list = document.querySelector('#readme-list');
      const items = [...document.querySelectorAll('#readme-list > li')];
      const flexColumn = document.querySelector('#flex-column');
      const flexColumnWrap = flexColumn && flexColumn.querySelector('.byok-tr-wrapper');
      const flexRowWrap = document.querySelector('#flex-row .byok-tr-wrapper');
      const columnRect = flexColumn && flexColumn.getBoundingClientRect();
      const columnWrapRect = flexColumnWrap && flexColumnWrap.getBoundingClientRect();
      const rowRect = flexRowWrap && flexRowWrap.getBoundingClientRect();
      const table = document.querySelector('#readme-table');
      return {
        headerWraps: wrapCount('#site-header'),
        navWraps: wrapCount('#repo-nav'),
        fileListWraps: wrapCount('#file-list'),
        asideWraps: wrapCount('#sidebar'),
        footerWraps: wrapCount('#site-footer'),
        articleWraps: article ? article.querySelectorAll('.byok-tr-wrapper').length : -1,
        listItems: items.length,
        liWraps: items.map((li) => li.querySelectorAll('.byok-tr-wrapper').length),
        directListWraps: list ? list.querySelectorAll(':scope > .byok-tr-wrapper').length : -1,
        columnWidth: columnRect ? columnRect.width : 0,
        columnWrapWidth: columnWrapRect ? columnWrapRect.width : 0,
        rowWrapWidth: rowRect ? rowRect.width : 0,
        rowWrapHeight: rowRect ? rowRect.height : 0,
        rowWritingMode: flexRowWrap ? getComputedStyle(flexRowWrap).writingMode : '',
        tableRows: table ? table.rows.length : -1,
        tableCells: table ? table.querySelectorAll('td').length : -1,
        cellWraps: document.querySelector('#readme-cell') ? document.querySelector('#readme-cell').querySelectorAll('.byok-tr-wrapper').length : -1,
        tableDirectWraps: table ? table.querySelectorAll(':scope > .byok-tr-wrapper').length : -1,
        quoteWraps: document.querySelector('#quote') ? document.querySelector('#quote').querySelectorAll('.byok-tr-wrapper').length : -1,
        detailsSummaries: document.querySelector('#details') ? document.querySelector('#details').querySelectorAll(':scope > summary').length : -1,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth,
        bodyText: document.body.innerText
      };
    })()`,
    returnByValue: true
  });
  const state = result.result.value;

  assert.equal(state.headerWraps, 0, 'header 不应有译文');
  assert.equal(state.navWraps, 0, 'nav 不应有译文');
  assert.equal(state.fileListWraps, 0, 'GitHub 文件列表不应有译文');
  assert.equal(state.asideWraps, 0, 'aside 不应有译文');
  assert.equal(state.footerWraps, 0, 'footer 不应有译文');
  assert.ok(state.articleWraps >= 8, `正文应有译文，实际 ${state.articleWraps}`);
  assert.equal(state.listItems, 2, '译文不能增加列表项');
  assert.deepEqual(state.liWraps, [1, 1], '每个 li 内部只放一份译文');
  assert.equal(state.directListWraps, 0, 'ul 下不能出现译文兄弟节点');
  assert.ok(state.columnWidth > 500, 'fixture 的 flex column 应有宽度');
  assert.ok(state.columnWrapWidth >= state.columnWidth - 2, `flex column 译文应占满列宽：${state.columnWrapWidth}/${state.columnWidth}`);
  assert.ok(state.rowWrapWidth > 60, `flex row 译文不能缩成 1 个字：${state.rowWrapWidth}px`);
  assert.equal(state.rowWritingMode, 'horizontal-tb', '译文不能变成竖排');
  assert.equal(state.tableRows, 1, '表格行数不能改变');
  assert.equal(state.tableCells, 2, '表格单元格数不能改变');
  assert.equal(state.cellWraps, 1, '表格译文应放在单元格内部');
  assert.equal(state.tableDirectWraps, 0, '表格下不能出现译文兄弟节点');
  assert.ok(state.quoteWraps >= 1, '引用内应有译文');
  assert.equal(state.detailsSummaries, 1, 'details 的 summary 数量不能改变');
  assert.ok(state.scrollWidth <= state.innerWidth + 1, `页面不应横向溢出：${state.scrollWidth}/${state.innerWidth}`);
  assert.match(state.bodyText, /译：This is the main README paragraph/);

  async function run(expression) {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  }
  async function waitFor(condition) {
    for (let i = 0; i < 60; i++) {
      if (await run(condition)) return;
      await sleep(50);
    }
    assert.fail('等待条件超时 ' + condition);
  }
  async function restart(html, settings = {}, afterStart = '') {
    await run("action('stop')");
    await run(`sent.length = 0; window.delay = 0;
      document.body.innerHTML = ${JSON.stringify('<main>' + html + '</main>')};
      Object.assign(window.settings, { pageCharBudget: 120000 }, ${JSON.stringify(settings)});
      action('start').then(() => { ${afterStart} })`);
  }
  assert.deepEqual(await run('[begin.auto, begin.provider, begin.baseUrl]'), [true, 'openai', 'https://example.invalid/v1']);
  const currentScope = () => run("action('get-stats').then(r => r.stats.scope)");
  assert.equal(await currentScope(), 'main', '自动翻译应只翻译正文');
  await restart(`
    <p contenteditable="plaintext-only">DraftPlain</p>
    <div contenteditable="true"><p>DraftRich</p></div>
    <div role="textbox"><p>DraftTextbox</p></div>
    <p aria-hidden="true">HiddenParent</p>
    <div aria-hidden="true"><p>HiddenChild</p></div>
    <div style="opacity:0"><p>Transparent</p></div>
    <p translate="no">SkipThis</p><div class="notranslate"><p>SkipThat</p></div>
    <p id="edit">Original<span hidden>HiddenInline</span><span style="opacity:0">Invisible</span></p>
    <p id="pending">SoonHidden</p><p id="pendingDraft">SoonEditable</p>
    <details id="closed"><summary>Expand</summary><p>CollapsedBody</p></details>
  `, {}, "pending.hidden = true; pendingDraft.contentEditable = 'true'");
  await waitFor("document.querySelector('#edit[data-byok-id]') !== null");
  await run("edit.contentEditable = 'true'; edit.textContent = 'NewDraft'; document.querySelector('#closed').open = true");
  await waitFor("sent.includes('CollapsedBody') && !edit.hasAttribute('data-byok-id')");
  await sleep(350);
  assert.deepEqual(await run('sent'), ['Original', 'Expand', 'CollapsedBody']);
  await restart('<p>Duplicate source</p>', {}, 'window.delay = 650');
  await waitFor('sent.length > 0');
  await run("document.querySelector('main').insertAdjacentHTML('beforeend', '<p>Duplicate source</p>')");
  await waitFor("document.querySelectorAll('.byok-tr-wrapper').length === 2");
  assert.deepEqual(await run('sent'), ['Duplicate source']);
  await restart(Array.from({ length: 6 }, (_, i) =>
    '<p style="font-size:6px;overflow-wrap:anywhere">' + String(i) + 'x'.repeat(1399) + '</p>').join(''),
    { pageCharBudget: 5000 });
  await waitFor('sent.length >= 3');
  await sleep(350);
  assert.deepEqual(await run('sent.map(t => t.length)'), [1400, 1400, 1400]);
  await restart(`
    <ul><li>Item one</li><li><div>Item two</div></li></ul>
    <table><tr><th>Header</th><td>Body</td><td>120</td></tr></table>
    <details><summary>Open me</summary><p>Extra info</p></details>
    <p id="interactive">Read the <a href="#docs">docs</a> and run <code>npm test</code> now<br>Then continue<button>Copy</button></p>
    <p id="failed" title="site-title">Missing translation</p>
    <p id="plain">Regular paragraph</p>
  `);
  await waitFor("document.querySelector('summary[data-byok-id]') !== null");
  await run(`window.q = s => document.querySelector(s);
    window.visible = s => [...document.querySelectorAll(s)].filter(el=>el.getClientRects().length).length;
    window.clicked = false;
    q('#interactive button').onclick = () => { window.clicked = true; };
    window.original = q('#plain').firstChild;
    action('set-mode', {mode:'translation'})`);
  await sleep(450);
  assert.deepEqual(await run(`['li','td,th','summary','a','code','button','li .byok-tr-wrapper','td .byok-tr-wrapper,th .byok-tr-wrapper'].map(visible)`),
    [2, 3, 1, 1, 1, 1, 2, 2]);
  assert.equal(await run("q('main').innerText.includes('译：Regular paragraph')"), true);
  assert.equal(await run("q('main').innerText.split('Regular paragraph').length"), 2);
  assert.equal(await run("sent.some(s=>s.includes('npm test'))"), false);
  assert.equal(await run("sent.some(s=>s.includes('now Then continue'))"), true);
  await run("q('summary').click(); q('#interactive button').click()");
  await waitFor("clicked && q('details').open && sent.includes('Extra info')");
  await run("action('set-mode',{mode:'hover'})");
  assert.equal(await run("visible('.byok-tr-wrapper')"), 0);
  const pos = await run("(()=>{const r=q('#plain').getBoundingClientRect();return {x:r.left+5,y:r.top+5}})()");
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',...pos});
  await waitFor("visible('.byok-hover-open')===1");
  await run("action('stop')");
  assert.deepEqual(await run(`[q('#plain').firstChild===original, q('#failed').title,
    visible('li'),visible('td,th'),q('main').querySelectorAll('[data-byok-id],.byok-tr-wrapper,.byok-tr-source').length]`),
    [true,'site-title',2,3,0]);

  await restart(`
    <div id="row" style="display:flex;gap:10px;width:320px">
      <p style="flex:none;width:140px">Left</p><p style="flex:none;width:140px">Right</p>
    </div>
    <div id="grid" style="display:grid;grid-template-columns:1fr 1fr;width:440px">
      <p>First column</p><p>Second column</p>
    </div>
    <section id="nested"><div><div>Nested source is a single paragraph over thirty characters long.</div></div></section>
  `);
  await waitFor("q('#nested .byok-tr-wrapper') !== null");
  assert.deepEqual(await run(`[q('#row').scrollWidth,q('#row').childElementCount,q('#grid').childElementCount,
    q('#grid p').offsetTop === q('#grid p:last-of-type').offsetTop,visible('#nested .byok-tr-wrapper')]`),
    [320,2,2,true,1]);
  await restart('<section id="left"><p id="move">Move me</p></section><section id="right"></section>');
  await waitFor("q('#move[data-byok-id]') !== null");
  await run("q('#right').append(q('#move'))");
  await waitFor("q('#move + .byok-tr-wrapper')?.textContent === '译：Move me'");
  assert.equal(await run("visible('#left .byok-tr-wrapper')"), 0);
  await run("window.reused = q('#move'); reused.remove()");
  await waitFor("!reused.hasAttribute('data-byok-id')");
  await run("reused.textContent='Reused node'; q('#left').append(reused)");
  await waitFor("q('#move + .byok-tr-wrapper')?.textContent === '译：Reused node'");
  await run("q('main').outerHTML='<main><p>New page</p></main>'");
  await waitFor("q('main .byok-tr-wrapper')?.textContent === '译：New page'");
  await run("q('main').insertAdjacentHTML('beforeend','<p id=empty></p>')");
  await sleep(300);
  await run("q('#empty').textContent='Populated later'");
  await waitFor("q('#empty + .byok-tr-wrapper')?.textContent === '译：Populated later'");
  // 根节点范围评估有采样上限，实际滚动到采样之外的段落仍应被翻译。
  const started = Date.now();
  await restart('<p>Repeating article text</p>'.repeat(8200) + '<p id="tail">Last paragraph</p>');
  const initialMs = Date.now() - started;
  await waitFor("sent.includes('Repeating article text')");
  assert.equal(await run("sent.includes('Last paragraph')"), false);
  await run("q('#tail').scrollIntoView()");
  await waitFor("q('#tail + .byok-tr-wrapper')?.textContent === '译：Last paragraph'");
  console.log('  ✓ 8201 段页面初始扫描与远端滚动，含测试页准备耗时 ' + initialMs + ' ms');
  await run("window.scrollTo(0,0)");

  const scopeHtml = `
    <header><p>Welcome back</p></header>
    <nav><a href="#story">Docs</a><button>Sign in</button><input value="Draft"></nav>
    <main><p id="story">Main story</p><p id="next">Next paragraph</p></main>
    <aside><p id="related">Related stories</p><div>Tip</div></aside>
    <footer><p>All rights reserved</p></footer>
    <p hidden>Hidden</p><p contenteditable>Editing</p><p translate="no">Skipped</p>
    <pre><code>Example code</code></pre>`;
  async function startScope(scope) {
    await run("action('stop')");
    await run(`sent.length = 0; document.body.innerHTML = ${JSON.stringify(scopeHtml)};
      action('start', {scope: ${JSON.stringify(scope)}})`);
    assert.equal(await currentScope(), scope);
  }
  await startScope('main');
  await waitFor("visible('.byok-tr-wrapper') === 2");
  assert.deepEqual(await run('sent.slice().sort()'), ['Main story', 'Next paragraph']);
  const fullText = ['Welcome back', 'Docs', 'Main story', 'Next paragraph', 'Related stories', 'Tip', 'All rights reserved'].sort();
  await run("action('start', {scope:'full'})");
  assert.equal(await currentScope(), 'full');
  await waitFor(`visible('.byok-tr-wrapper') >= ${fullText.length}`);
  assert.deepEqual(await run('sent.slice().sort()'), fullText, '扩大范围时不重复发送已翻译的正文');
  await startScope('full');
  await waitFor(`visible('.byok-tr-wrapper') >= ${fullText.length}`);
  assert.deepEqual(await run('sent.slice().sort()'), fullText);
  assert.deepEqual(await run(`[q('nav a').hash, getComputedStyle(q('nav a .byok-tr-wrapper')).display,
    q('nav button').textContent]`), ['#story', 'inline', 'Sign in']);

  await run("window.savedTranslation = q('main .byok-tr-wrapper'); action('start', {scope:'full'})");
  await run("action('set-style', {translationStyle:'highlight', translationScale:115})");
  assert.deepEqual(await run(`(() => {
    const {byokStyle, byokScale} = document.documentElement.dataset;
    const css = getComputedStyle(savedTranslation);
    return [byokStyle, byokScale, savedTranslation === q('main .byok-tr-wrapper'),
      css.backgroundColor !== 'rgba(0, 0, 0, 0)', parseFloat(css.fontSize)];
  })()`), ['highlight', '115', true, true, 18.4]);
  await sleep(500);
  assert.deepEqual(await run('sent.slice().sort()'), fullText, '重复启动或改变译文样式不应重译');
  await run("action('stop')");
  assert.equal(await run("!q('[data-byok-style], [data-byok-scale], .byok-tr-wrapper')"), true);

  const shift = (down) => send('Input.dispatchKeyEvent', {
    type: down ? 'keyDown' : 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, modifiers: down ? 8 : 0
  });
  const positionOf = selector => run(`(() => {
    const r = q('${selector}').getBoundingClientRect();
    return { x: r.left + 5, y: r.top + 5 };
  })()`);
  const moveTo = (pos, withShift) => send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', ...pos, modifiers: withShift ? 8 : 0
  });
  async function pointAt(selector, withShift = false) {
    return moveTo(selector ? await positionOf(selector) : { x: 1100, y: 1650 }, withShift);
  }
  // 留出悬停计时和合并请求的时间，再检查是否误发。
  const waitForHover = () => sleep(600);
  await startScope('point');
  await waitForHover();
  assert.deepEqual(await run('sent'), [], '按段翻译启动时不应发出请求');
  await pointAt('#story');
  await run(`q('#story').dispatchEvent(new PointerEvent('pointermove', {
    bubbles: true, pointerType: 'mouse', shiftKey: true, clientX: 5, clientY: q('#story').getBoundingClientRect().top + 5
  }))`);
  await waitForHover();
  assert.deepEqual(await run('sent'), [], '普通悬停和网页合成的事件都不应触发翻译');
  await run(`window.gestures = [];
    for (const type of ['pointermove','keydown','keyup']) {
      window.addEventListener(type, e => gestures.push([e.type,e.target.id,e.shiftKey,Math.round(e.timeStamp),Math.round(performance.now())]));
    }`);
  await pointAt(null);
  // 先定位，再连续发出一对键鼠事件。两次操作之间等待 CDP 回复可能把轻触变成长按。
  await pointAt('#story');
  await Promise.all([shift(true), pointAt(null, true)]);
  await waitForHover();
  const nextPosition = await positionOf('#next');
  await Promise.all([moveTo(nextPosition, true), shift(false)]);
  await waitForHover();
  assert.deepEqual(await run('sent'), [], '移出段落或提前松开 Shift 应取消翻译 ' + JSON.stringify(await run('gestures')));
  assert.equal(await run("q('input').focus(); document.activeElement === q('input')"), true);
  await shift(true);
  await pointAt('#story', true);
  await waitForHover();
  await shift(false);
  assert.deepEqual(await run('sent'), [], '在输入框中使用 Shift 不应触发按段翻译');
  await run("q('input').blur()");
  await run(`window.editor = document.createElement('div'); document.body.append(editor);
    const draft = document.createElement('input');
    editor.attachShadow({mode:'open'}).append(draft); draft.focus()`);
  await shift(true);
  await pointAt('#next', true);
  await waitForHover();
  await shift(false);
  assert.deepEqual(await run('sent'), [], '网页组件中的输入框同样应受保护');
  await run('editor.remove()');
  await pointAt(null);
  await pointAt('#story');
  await shift(true);
  await run("q('#story').textContent = 'Changed before sending'");
  await waitForHover();
  await shift(false);
  assert.deepEqual(await run('sent'), [], '悬停期间原文被替换时应取消翻译');
  await pointAt(null);
  await shift(true);
  await pointAt('#related', true);
  await waitFor("q('aside .byok-tr-wrapper')?.textContent === '译：Related stories'");
  await shift(false);
  await run(`q('#related').textContent = 'Updated stories';
    q('main').insertAdjacentHTML('beforeend', '<p>New paragraph</p>')`);
  await waitForHover();
  assert.deepEqual(await run('sent'), ['Related stories'], '按段翻译只发送指向的段落，不自动发送页面更新');
  assert.equal(await run("visible('aside .byok-tr-wrapper')"), 0, '换文后应移除旧译文');
  await run('window.delay = 350');
  await pointAt('#next');
  await shift(true);
  await waitFor("sent.includes('Next paragraph')");
  await shift(false);
  await run("q('#next').textContent = 'Changed during translation'; window.delay = 0");
  await waitForHover();
  assert.deepEqual(await run('sent'), ['Related stories', 'Next paragraph'], '请求期间换文也不能自动补发');
  assert.equal(await run("visible('main .byok-tr-wrapper')"), 0, '过期响应不应写回页面');
  await run("action('stop')");
  await shift(true);
  await pointAt('#story', true);
  await waitForHover();
  await shift(false);
  assert.deepEqual(await run('sent'), ['Related stories', 'Next paragraph'], '停止后不再响应 Shift 悬停');

  // 只翻译可见且需要翻译的段落。跳过的段落仍需跟踪 SPA 更新。
  await run("document.documentElement.lang = 'zh-CN'");
  await restart(`
    <p id="same">这是已经写好的中文。</p><p>English text</p>
    <p lang="zh-Hant">繁體字轉換</p><p>日本語の文章です</p>
    <p>中文与 English 混排</p><p hidden>隐藏的中文</p>
  `, {skipTargetLanguage:true});
  await waitFor("sent.length >= 4");
  assert.deepEqual(await run('sent'),['English text','繁體字轉換','日本語の文章です','中文与 English 混排']);
  const stats = () => run("action('get-stats').then(r=>r.stats)");
  const mixed = await stats();
  assert.equal(mixed.skipped, 1);
  assert.equal(mixed.chars, await run("sent.join('').length"));
  await run("q('#same').textContent = 'Replaced with English'");
  await waitFor("sent.includes('Replaced with English') && !!q('#same[data-byok-id]')");
  assert.equal((await stats()).skipped,0);
  await run("q('#same').textContent = '这是新内容。'");
  await waitFor("action('get-stats').then(r=>r.stats.skipped===1 && !q('#same[data-byok-id]'))");
  assert.equal(await run('sent.length'),5);
  await restart('<p>中文内容也要发送</p>',{skipTargetLanguage:false});
  await waitFor("sent.length===1");
  assert.equal((await stats()).skipped,0);
  await restart('<p lang="fr">Bonjour le monde</p><p lang="en">Hello again</p>',{skipTargetLanguage:true,targetLang:'en'});
  await waitFor("sent.length>0");
  assert.deepEqual(await run('sent'),['Bonjour le monde']);
  await run("action('stop')");
  await run("document.documentElement.lang='en'; settings.targetLang='zh-CN'");

  // 模拟关闭浏览器滚动锚定的长文和独立阅读区。
  for (const nested of [false,true]) {
    const style = nested ? 'height:700px;overflow-y:auto;overflow-anchor:none' : '';
    await restart(`<section id="reader" style="${style}">`+
      '<p style="line-height:24px;margin:0">Keep my reading position</p>'.repeat(150) + '</section>');
    await waitFor("visible('p[data-byok-id]')>=65");
    // 分别让定位点落在原文和译文上，留足向上滚动的距离。
    await run(`document.documentElement.style.overflowAnchor='none';
      window.scrollArea = ${nested ? "q('#reader')" : 'document.scrollingElement'};
      window.reading = q('#reader > p:nth-of-type(28)');
      scrollArea.scrollTop += reading.getBoundingClientRect().top - ${nested ? 405 : 440}`);
    await sleep(320);
    const readPosition = await run("reading.getBoundingClientRect().top");
    assert.ok(readPosition > 360 && readPosition < 460);
    for (const change of ["action('toggle-mode')","action('toggle-mode')","action('set-style',{translationScale:130})"]) {
      await run(change);
      await sleep(260);
      const after = await run("reading.getBoundingClientRect().top");
      assert.ok(Math.abs(readPosition-after)<2, `${nested?'滚动区':'网页'} ${change} 段落位置 ${readPosition} → ${after}，当前显示 ${(await stats()).mode}`);
    }
    assert.deepEqual(await run('sent'), ['Keep my reading position']);
    await run("scrollArea.scrollTop=0; document.documentElement.style.overflowAnchor=''; action('stop')");
  }

  await run(`Object.defineProperty(window,'Translator',{configurable:true,value:{
    availability:async ()=>'downloadable', create:async ()=>{throw new DOMException('Click needed','NotAllowedError')}
  }}); true`);
  await restart('<p>Local activation</p>', { provider:'local', baseUrl:'' });
  await waitFor("q('.byok-banner-btn')?.textContent === '启用本地翻译'");
  const close = await run("(()=>{const r=q('.byok-banner-close').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()");
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, button:'left', clickCount:1, ...close });
  }
  await waitFor("!q('#byok-banner') && !JSON.parse(document.documentElement.dataset.byokState).active");
  assert.equal(await run('sent.length'), 0);
  await run(`Object.defineProperty(window,'Translator',{configurable:true,value:{
    availability:async ()=>'available',create:async ()=>({translate:async text=>'完整译文 '+text,destroy(){}})
  }}); true`);
  await restart('<p>Local paragraph</p>', {provider:'local',debug:false});
  await waitFor("!!q('.byok-tr-wrapper')");
  assert.equal(await run('localLogs.length'),0);
  await restart('<p>Local log paragraph</p>', {provider:'local',debug:true});
  await waitFor("!!q('.byok-tr-wrapper')");
  const [entry] = await run('localLogs');
  assert.equal(entry?.text, 'Local log paragraph');
  assert.equal(entry.result,'完整译文 Local log paragraph');
  assert.equal(entry.sourceLang,'en');
  assert.ok(entry.runToken);
  // 同一页按语言对选择本地翻译器，不让某一种语言拦住其他段落。
  await run(`window.pairs=[]; window.destroyed=[]; localLogs.length=0;
    document.documentElement.lang = 'zh-CN';
    Object.defineProperty(window,'Translator',{configurable:true,value:{
      availability:async ({sourceLanguage}) => sourceLanguage==='ko' ? 'unavailable' : 'available',
      create:async ({sourceLanguage:s,targetLanguage:t})=>{
        pairs.push([s,t]);
        return {translate:async text=>s+'-'+text,destroy(){destroyed.push(s)}};
      }
    }}); true`);
  await restart(`<p>中文段落</p><p>English paragraph</p><p>한국어 문장</p>
    <p>はじめまして</p><p lang="fr">Bonjour</p><p>English paragraph</p>`, {provider:'local',debug:true});
  await waitFor("visible('.byok-tr-wrapper')===4");
  assert.deepEqual(await run("pairs"),[['en','zh'],['ja','zh'],['fr','zh']]);
  assert.deepEqual(await run("localLogs.map(e=>[e.sourceLang,e.text])"),
    [['en','English paragraph'],['ja','はじめまして'],['fr','Bonjour']]);
  assert.deepEqual(await run("[...document.querySelectorAll('.byok-tr-wrapper')].map(e=>e.textContent)"),
    ['en-English paragraph','ja-はじめまして','fr-Bonjour','en-English paragraph']);
  assert.equal((await stats()).skipped,1);
  assert.equal((await stats()).failed,1);
  assert.deepEqual(await run('sent'),[]);
  await run("action('stop')");
  assert.deepEqual(await run("destroyed.sort()"),['en','fr','ja']);

  const product = readFileSync(join(pluginRoot,'tests/fixtures/product-landing.html'),'utf8');
  await send('Emulation.setDeviceMetricsOverride', {width:1536,height:754,deviceScaleFactor:1,mobile:false});
  await run(`document.body.innerHTML=${JSON.stringify(product)};
    window.scrollTo(0,0);
    window.beforeProduct=document.body.innerHTML;
    settings.targetLang='en';
    settings.debug=false;
    sent.length=0;
    Object.defineProperty(window,'Translator',{configurable:true,value:{
      availability:async ()=>'available',
      create:async ({sourceLanguage,targetLanguage})=>({
        translate:async text=>{
          sent.push([sourceLanguage,targetLanguage,text]);
          return text.length>30 ? 'English explanation of the product and its features. '.repeat(5) : 'English heading';
        },destroy(){}
      })
    }}); true`);
  const landing = await run("action('start').then(r=>{q('#transient').hidden=true;return r.stats})");
  assert.equal(landing.pending,6,'底部 main 不能遮蔽首屏标题、简介和模块内容');
  await waitFor("visible('#product .byok-tr-wrapper')===5");
  assert.deepEqual(await run('sent'),[
    '腾讯云小程序解决方案',
    '为小程序提供从 AI Coding、Agent 能力、后端云资源到开发模型的一站式解决方案。',
    '云开发 CloudBase：AI-Native 的小程序开发平台',
    '云开发 CloudBase',
    '为小程序开发和运行而设计，提供身份认证、数据库、云函数与容器和文件存储等能力。'
  ].map(text=>['zh','en',text]),'只发送可见正文，跳过导航、按钮、隐藏副本和账号信息');
  await run("action('set-style',{translationScale:130})");
  const checkHero = async () => {
    assert.ok(await run(`[...q('#hero').querySelectorAll('.byok-tr-wrapper')].every(w=>
      w.clientHeight>0 && w.scrollHeight<=w.clientHeight+1 && !w.closest('p,h1') &&
      w.getBoundingClientRect().bottom<=q('#hero .actions').getBoundingClientRect().top+1)`),'译文未被标题或简介的限行样式裁掉');
    assert.ok(await run(`(() => {
      const a=q('#hero a'), r=a.getBoundingClientRect();
      return r.bottom<=q('#features').getBoundingClientRect().top &&
        document.elementFromPoint(r.left+3,r.top+3)===a;
    })()`),'放大译文后操作按钮仍可点击，且不覆盖下一个模块');
  };
  await checkHero();
  await run("action('set-mode',{mode:'translation'})");
  await checkHero();
  assert.equal(await run("q('#hero').querySelectorAll('.byok-tr-source').length"),2);
  await run("action('set-mode',{mode:'bilingual'})");
  await run("q('#more').scrollIntoView()");
  await waitFor("sent.length>=7");
  assert.deepEqual(await run("sent.slice(5).map(x=>x[2]).sort()"),['更多应用场景','运行环境说明'].sort());
  await run("window.scrollTo(0,0); action('start',{scope:'full'})");
  await waitFor("sent.some(x=>x[2]==='立即体验')");
  await sleep(400);
  assert.ok(await run("!!q('#features section header > div[data-byok-id]')"),'切到全页仍保留模块介绍');
  assert.equal(await run("sent.filter(x=>x[2].startsWith('为小程序开发和运行')).length"),1);
  await run("q('#transient').hidden=false; action('stop')");
  assert.equal(await run("document.body.innerHTML===beforeProduct"),true,'停止后还原原始页面');
  await run("q('#transient').hidden=true; sent.length=0; action('start')");
  await waitFor("visible('#hero .byok-tr-wrapper')===2");
  await run(`q('#hero').outerHTML='<div id="hero" role="banner"><h1>新版解决方案</h1><p>新版的产品介绍也应参与翻译，替换页面内容后会继续随页面滚动加载。</p></div>'`);
  await waitFor("sent.some(x=>x[2]==='新版解决方案')");
  await run("action('stop')");
  await run(`window.scrollTo(0,0); sent.length=0;
    q('#product main').innerHTML='<p>独立正文</p>'; action('start')`);
  await run("q('#product main').scrollIntoView()");
  await waitFor("sent.length>0");
  assert.deepEqual(await run('sent'),[['zh','en','独立正文']],'已有正文段落时保留 main 范围');
  await run("action('stop')");
  console.log('content-layout-test: 22 passed, 0 failed');
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  child.kill('SIGKILL');
  server.close();
  // Chrome 子进程可能比主进程晚退出并继续写盘，重试几次，最终失败也不再让测试报错。
  for (let i = 0; i < 6; i += 1) {
    try {
      rmSync(profile, { recursive: true, force: true });
      break;
    } catch {
      if (i === 5) break;
      await sleep(200);
    }
  }
}
