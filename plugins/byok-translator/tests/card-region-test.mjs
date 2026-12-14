/* 真实扩展与鼠标输入。只访问回环页面，模型在内容脚本的隔离环境中模拟。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { withLiveBrowser } from './live-pages-test.mjs';

const titles = ['Institute news', 'Academic practice', 'Responsible scaling policy', 'Research plans'];
const cards = titles.map(title => [title, 'Read more about ' + title]);
const slugs = ['first', 'second', 'third', 'fourth'];
const outside = 'Other stories from the same publication';
const html = `<!doctype html><html lang="en"><style>
  main { padding: 150px 24px 0 }
  ul { display: grid; grid-template-columns: repeat(4,1fr); gap: 14px; list-style: none; padding: 0 }
  li { padding: 8px }
  a, img { display: block }
  img { width: 100%; height: 280px; background: #abc }
</style><main><article><p>${outside}</p><section><div><div><div>
  <ul id="private-list">${cards.map(([title, summary], i) => `
    <li><article><a href="/article/${slugs[i]}?view=private-preview#intro">
      <img alt=""><h3>${title}</h3><p>${summary}</p><p translate="no">Private note</p>
    </a></article></li>`).join('')}
  </ul>
</div></div></div></section></article></main></html>`;

// 只在这个测试页面记录封闭工具条和交给模拟模型的文字。
function prepare(reverse) {
  const list = document.querySelector('ul');
  globalThis.originalList = list.cloneNode(true);
  if (reverse) {
    list.append(...[...list.children].reverse());
    for (const link of list.querySelectorAll('a')) link.href = link.pathname;
  }
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (options) {
    const root = attach.call(this, options);
    if (this.id === 'byok-region-host') globalThis.picker = root;
    return root;
  };
  globalThis.calls = [];
  Object.defineProperty(globalThis, 'Translator', { configurable: true, value: {
    availability: async () => 'available',
    create: async () => ({
      destroy() {},
      translate: async text => { calls.push(text); return '译 ' + text; }
    })
  }});
}

async function waitFor(read, ready, description) {
  let value;
  for (let i = 0; i < 100; i++) {
    value = await read();
    if (ready(value)) return value;
    await sleep(40);
  }
  assert.fail(description + '，实际 ' + JSON.stringify(value));
}

async function checkRegions(t, { send, evaluate, until }, url) {
  const tabId = await evaluate(`chrome.tabs.create({active:true,url:${JSON.stringify(url)}}).then(t=>t.id)`);
  await until(`chrome.tabs.get(${tabId}).then(t=>t.status==='complete' && t.url===${JSON.stringify(url)})`);
  const target = (await send('Target.getTargets')).targetInfos.find(info => info.url === url);
  const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const web = (method, params) => send(method, params, sessionId);
  await web('Page.bringToFront');
  await web('Emulation.setDeviceMetricsOverride', { width: 1240, height: 850, deviceScaleFactor: 1, mobile: false });
  const page = (fn, ...args) => evaluate(`chrome.scripting.executeScript({
    target:{tabId:${tabId}},func:${fn},args:${JSON.stringify(args)}
  }).then(r=>r[0].result)`);
  const key = JSON.stringify('byok.siteReading.' + new URL(url).origin);
  const rule = () => evaluate(`chrome.storage.local.get(${key}).then(r=>r[${key}] || null)`);
  const stats = () => evaluate(`chrome.tabs.sendMessage(${tabId},{type:'byok:get-stats'}).then(r=>r.stats)`);
  async function command(type, options = {}) {
    const message = { type: 'byok:' + type, tabId, expectedUrl: url, expectedProvider: 'local', targetLang: 'zh-CN', ...options };
    const result = await evaluate(`chrome.runtime.sendMessage(${JSON.stringify(message)})`);
    assert.ok(result.ok, type + ' ' + result.error);
  }

  async function reload(reverse = false) {
    await evaluate(`new Promise(resolve=>{
      function loaded(id,change) {
        if(id!==${tabId} || change.status!=='complete') return;
        chrome.tabs.onUpdated.removeListener(loaded);
        resolve();
      }
      chrome.tabs.onUpdated.addListener(loaded);
      chrome.tabs.reload(${tabId});
    })`);
    await page(prepare, reverse);
  }

  async function click(action) {
    const point = await waitFor(() => page(name => {
      const el = name === 'image' ? document.querySelector('li:nth-child(3) img')
        : name === 'excluded' ? document.querySelector('li:nth-child(2) img')
        : picker.querySelector('[data-action="' + name + '"]');
      if (!el || el.disabled || !el.getClientRects().length) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, action), Boolean, '等待可点击的 ' + action);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await web('Input.dispatchMouseEvent', { type, ...point, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
    }
  }

  async function checkTranslation(expected) {
    await waitFor(stats, s => !s.pending && s.rendered === expected.length, '翻译范围不符');
    assert.deepEqual((await page(() => calls)).sort(), [...expected].sort());
  }

  async function checkPaused(expected) {
    await waitFor(stats, s => s.regionMissing && !s.rendered, '目标不再唯一时应暂停并还原');
    assert.equal(await page(() => calls.length), expected.length, '原选择不能沿用到变更后的内容');
    assert.equal(await page(() => document.querySelectorAll('.byok-tr-wrapper').length), 0);
  }

  await t.test('仅本次不写入规则，原节点被另一张卡片复用时暂停', async () => {
    await reload();
    await command('pick-region');
    await click('image');
    await click('once');
    await checkTranslation(cards[2]);
    assert.equal(await rule(), null);
    await page(() => { document.querySelector('li:nth-child(3) a').href = '/article/new'; });
    await checkPaused(cards[2]);
  });

  for (const group of [false, true]) {
    for (const include of [true, false]) {
      await t.test((include ? '只译' : '跳过') + (group ? '整组' : '单卡') + '，刷新并倒序后保持范围', async () => {
        await command('reset-regions');
        await reload();
        await command('pick-region');
        await click('image');
        // 等待指纹异步计算与工具条重排结束，确认单卡保存前会提示本地留存。
        await waitFor(() => page(() => picker.querySelector('.hint').textContent), s => s.includes('指纹'), '缺少指纹说明');
        if (group) await click('group');
        assert.equal(await page(() => location.href), url, '预览不触发链接');
        assert.deepEqual(await page(() => calls), [], '预览不翻译');
        assert.equal(await rule(), null, '预览不写入规则');
        await click(include ? 'include' : 'exclude');
        const saved = await waitFor(rule, Boolean, '未保存选区');
        const selector = include ? saved.include : saved.exclude[0];
        assert.match(selector, group ? /(?:^|>\s*)ul$/ : /^card:v1:[0-9a-f]{32}:[0-9a-f]{64}:/);
        assert.doesNotMatch(JSON.stringify(saved), /private-list|responsible|third|127\.0\.0\.1|private-reader|private-preview|intro|nth-/i);
        const expected = include ? (group ? cards.flat() : cards[2])
          : [outside, ...(group ? [] : cards.filter((_, i) => i !== 2).flat())];
        if (!include) {
          await waitFor(() => page(() => !!document.querySelector('#byok-banner')), Boolean, '等待排除生效');
          assert.deepEqual(await page(() => calls), []);
          await command('toggle', { action: 'start' });
        }
        await checkTranslation(expected);
        await reload(true);
        await command('toggle', { action: 'start' });
        await checkTranslation(expected);
        if (include) {
          await page(whole => {
            const list = document.querySelector('ul');
            if (whole) list.after(originalList);
            else list.append(originalList.children[2]);
          }, group);
          await checkPaused(expected);
          if (!group) {
            await reload(true);
            await command('toggle', { action: 'start' });
            await checkTranslation(expected);
            await page(() => { document.querySelector('a[href$="/third"]').href = '/article/changed'; });
            await checkPaused(expected);
          }
        } else {
          await command('toggle', { action: 'start', scope: 'full' });
          await checkTranslation(expected);
          await command('toggle', { action: 'stop' });
          // 倒序后原第三张已移至第二位。重新选区也不能放行被排除的节点。
          await command('pick-region');
          await click('excluded');
          assert.ok(await page(() => picker.querySelector('[data-action="once"]').hidden));
          await click('cancel');
          assert.deepEqual((await page(() => calls)).sort(), [...expected].sort());
          assert.deepEqual(await rule(), saved);
        }
      });
    }
  }
}

test('Chrome 实际加载扩展后选择卡片', async t => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/private-reader';
  try {
    await withLiveBrowser([['cards', url]], ctx => checkRegions(t, ctx, url));
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
