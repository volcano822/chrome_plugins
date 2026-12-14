/* 仅用 about:blank 和回环地址，运行与公开页相同的检测和判定。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { withBrowser } from './ui-browser.mjs';
import { prepare, inspect, pagePassed } from './live-page-probe.mjs';
import { runCase, withLiveBrowser } from './live-pages-test.mjs';

function fixture() {
  document.documentElement.removeAttribute('data-byok-mode');
  document.body.innerHTML = `<style>
    article { display: grid; grid-template-columns: 250px 250px }
    a { display: block; overflow: hidden }
    h2 { margin: 0; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1; overflow: hidden }
    .byok-tr-wrapper { display: block }
  </style><article>
    <a href="#first"><h2>One title</h2></a>
    <a href="#last"><h2>One title</h2></a>
  </article>`;
  window.clicks = 0;
  document.querySelector('a').addEventListener('click', event => {
    event.preventDefault();
    window.clicks++;
  });
}
function render() {
  document.querySelectorAll('h2').forEach((el, index) => {
    el.dataset.byokId = String(index);
    el.insertAdjacentHTML('afterend', '<span class="byok-tr-wrapper" data-byok-for="' + index + '">测试译文</span>');
  });
  window.wrapper = document.querySelector('.byok-tr-wrapper');
}
function restore() {
  document.querySelectorAll('.byok-tr-wrapper').forEach(el => el.remove());
  document.querySelectorAll('[data-byok-id]').forEach(el => el.removeAttribute('data-byok-id'));
}

test('live-page-probe (offline Chrome)', async t => {
  let ran = false;
  await withBrowser('live-page-probe', async ({evaluate, mouse}) => {
    ran = true;
    const call = (fn, ...args) => evaluate('(' + fn.toString() + ')(...' + JSON.stringify(args) + ')');
    async function sample(fault, after) {
      await call(fixture);
      const page = await call(prepare, 'h2', 'h2', false);
      assert.equal(page.missing, undefined);
      await call(render);
      if (fault) await call(fault);
      const result = {};
      for (const step of ['main', 'scroll', 'only', 'full']) result[step] = await call(inspect, step);
      await call(restore);
      if (after) await call(after);
      result.stop = await call(inspect, 'stop');
      return result;
    }
    async function clickFirst() {
      await mouse('mousePressed', 36, 18, 1);
      await mouse('mouseReleased', 36, 18);
      return evaluate('window.clicks');
    }
    await t.test('相同文字的不同节点不重复，切换模式不增加分母', async () => {
      const result = await sample();
      assert.ok(pagePassed(result));
      assert.equal(await clickFirst(), 1);
      assert.equal(result.main.expectedNodes, 2);
      assert.equal(result.main.extraWrappers, 0);
      assert.deepEqual(result.stop.duplicates, {expectedNodes:2, extraWrappers:0});
      assert.equal(result.stop.linksChecked, 2);
      assert.equal(result.stop.residue, 0);
    });
    await t.test('缺少未标记的目标段落时，覆盖率下降且不虚报重复',async()=>{
      const result=await sample(()=>{
        probe.later.removeAttribute('data-byok-id');
        document.querySelector('[data-byok-for="1"]').remove();
      });
      assert.equal(pagePassed(result),false);
      assert.deepEqual(result.stop.coverage,{targets:2,translated:1});
      assert.deepEqual(result.stop.duplicates,{expectedNodes:1,extraWrappers:0});
    });
    await t.test('同一节点的两条多余译文多次出现只计一次', async () => {
      const result = await sample(() => wrapper.after(wrapper.cloneNode(true), wrapper.cloneNode(true)));
      assert.equal(pagePassed(result), false);
      assert.equal(result.main.extraWrappers, 2);
      assert.deepEqual(result.stop.duplicates, {expectedNodes:2, extraWrappers:2});
    });
    await t.test('没有原文标记的多余译文', async () => {
      const result = await sample(() => {
        const copy = wrapper.cloneNode(true);
        copy.dataset.byokFor = 'unknown';
        wrapper.after(copy);
      });
      assert.equal(pagePassed(result), false);
      assert.equal(result.main.orphanWrappers, 1);
    });
    await t.test('检查点之外的原文标记缺少译文', async () => {
      const result = await sample(() => document.body.insertAdjacentHTML('beforeend','<p data-byok-id="3">Unpaired</p>'));
      assert.equal(pagePassed(result), false);
      assert.equal(result.main.missingWrappers, 1);
      assert.equal(result.main.expectedNodes, 3);
    });
    await t.test('两个原文节点复用同一标记', async () => {
      const result = await sample(() => document.body.append(probe.first.cloneNode(true)));
      assert.equal(pagePassed(result), false);
      assert.equal(result.main.duplicateIds, 1);
    });
    await t.test('同一原文节点在本轮改变文字后按新版本计数', async () => {
      await call(fixture);
      await call(prepare, 'h2', 'h2', false);
      await call(render);
      await call(inspect,'main');
      await call(() => { probe.first.textContent='New version'; });
      await call(inspect,'scroll');
      assert.deepEqual((await call(inspect,'stop')).duplicates, {expectedNodes:3, extraWrappers:0});
    });
    await t.test('限行标题内部的译文被裁掉', async () => {
      const result = await sample(() => probe.first.append(wrapper));
      assert.equal(pagePassed(result), false);
      assert.equal(result.main.clipped, 1);
    });
    await t.test('网格内横向裁切，整页宽度不变', async () => {
      const result = await sample(() => { wrapper.style.width = '320px'; });
      assert.equal(result.main.overflow, 0);
      assert.equal(pagePassed(result), false);
      assert.equal(result.main.clipped, 1);
    });
    await t.test('固定高度卡片裁掉译文', async () => {
      const result = await sample(() => { wrapper.parentElement.style.height = '20px'; });
      assert.equal(pagePassed(result), false);
      assert.equal(result.main.clipped, 1);
    });
    await t.test('有尺寸但不可见的译文', async () => {
      const result = await sample(() => { wrapper.style.visibility = 'hidden'; });
      assert.equal(pagePassed(result), false);
      assert.equal(result.main.first, false);
    });
    await t.test('还原时替换了包住标题的链接，丢失点击事件', async () => {
      const result = await sample(null, () => {
        const link = document.querySelector('a');
        const clone = link.cloneNode(false);
        clone.append(...link.childNodes);
        link.replaceWith(clone);
      });
      assert.equal(await clickFirst(), 0);
      assert.equal(pagePassed(result), false);
      assert.equal(result.stop.linksIntact, false);
    });
    await t.test('还原遗漏了页面显示模式标记', async () => {
      const result = await sample(null, () => { document.documentElement.dataset.byokMode = 'translation'; });
      assert.equal(pagePassed(result), false);
      assert.equal(result.stop.residue, 1);
    });
  });
  assert.ok(ran, '没有运行离线 Chrome 检查');
});

test('live pages runner (loopback only)', async t => {
  const requests = [];
  const server = createServer((req,res) => {
    requests.push(req.url);
    res.writeHead(req.url==='/denied'?403:200,{'Content-Type':'text/html; charset=utf-8'});
    res.end(`<!doctype html><html lang="en"><main>
      <p>Read the <a href="#next">first part</a> of this synthetic article.</p>
      <p id="next">Call <code>demo(7)</code> after 25 seconds.</p>
    </main></html>`);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const sample=['fixture',origin+'/article','main p','main p'];
  try {
    await withLiveBrowser([sample],async ctx=>{
      await t.test('模拟翻译的临时副本禁止向翻译接口发请求',async ()=>{
        const url=JSON.stringify(origin+'/probe');
        const blocked=await ctx.evaluate('fetch('+url+').then(()=>false,()=>true)');
        assert.equal(blocked,true);
        assert.equal(requests.includes('/probe'),false);
      });
      await t.test('真实扩展切换显示方式和翻译范围后正常还原，按轮次去重',async ()=>{
        const result=await runCase(ctx,sample);
        assert.equal(result.status,'pass',JSON.stringify(result));
        assert.deepEqual(result.duplicates,{expectedNodes:2,extraWrappers:0});
        assert.deepEqual(result.stop.coverage,{targets:2,translated:2});
        assert.equal(result.stop.linksChecked,1);
        assert.equal(result.stop.residue,0);
      });
      await t.test('403 返回完整正文也不能通过',async ()=>{
        const result=await runCase(ctx,['denied',origin+'/denied','p','p']);
        assert.equal(result.http,403);
        assert.equal(result.status,'unavailable');
      });
    });
  } finally {
    server.close();
  }
});
