import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { withBrowser } from './ui-browser.mjs';

test('选区操作条', async t => {
  await withBrowser('region-position', async ({send, evaluate, until, mouse, click}) => {
    for (const file of ['reading-rules', 'region-selectors', 'region-picker']) {
      await evaluate(readFileSync(new URL('../lib/' + file + '.js', import.meta.url), 'utf8'));
    }
    await evaluate(`
      document.body.innerHTML = '<main style="height:2000px"><ul><li>First</li><li>Second</li>' +
        '<li id="card"><article>Third card with a long summary</article></li><li>Fourth</li></ul></main>';
      const attach = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function(options) {
        const root = attach.call(this, options);
        if (this.id === 'byok-region-host') window.picker = root;
        return root;
      };
      const card = document.querySelector('#card');
      const bar = () => picker.querySelector('.bar');
      const center = el => {
        const r = el.getBoundingClientRect();
        return {x:r.x+r.width/2, y:r.y+r.height/2};
      };
      function launch(x, y, width, height) {
        scrollTo(0, 0);
        Object.assign(card.style, {position:'absolute', left:x+'px', top:y+'px', width:width+'px', height:height+'px'});
        byokRegionPicker.start({isAllowed:()=>true, label:'使用 Chrome 本机翻译', onSelect:()=>{}});
      }
      function measure() {
        const a = card.getBoundingClientRect(), b = bar().getBoundingClientRect();
        const v = visualViewport;
        const inside = r => r.left >= v.offsetLeft - 1 && r.top >= v.offsetTop - 1 &&
          r.right <= v.offsetLeft + v.width + 1 && r.bottom <= v.offsetTop + v.height + 1;
        return {
          covered:a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top,
          reachable:inside(b) && bar().scrollWidth <= bar().clientWidth &&
            [...bar().querySelectorAll('button')].filter(el=>!el.hidden).every(el=>inside(el.getBoundingClientRect())),
          marker:Math.abs(picker.querySelector('.mark').getBoundingClientRect().height - a.height) < 1,
          top:b.top, left:b.left
        };
      }
    `);
    const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor:1, mobile:false
    });
    const layout = () => evaluate('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(measure()))))');
    const check = async () => {
      const position = await layout();
      assert.ok(position.marker, '高亮跟随选区大小');
      assert.ok(position.reachable, '所有操作都在视口内');
      assert.ok(!position.covered, '有可用空位时不遮挡选区');
    };
    await viewport(1536, 810);
    await t.test('卡片下方放不下时避开摘要，悬停不移动操作条', async () => {
      await evaluate('launch(750, 195, 344, 550)');
      const {left, top} = await layout();
      await mouse('mouseMoved', 800, 450);
      const hover = await layout();
      assert.deepEqual([hover.left,hover.top], [left,top]);
      await click('card');
      await check();
      await evaluate('scrollTo(0, 180)');
      await check();
    });
    await t.test('上下均放不下时可用左右空位，图片加载后重新避让', async () => {
      for (const left of [540, 840]) {
        await evaluate('launch('+left+', 30, 150, 350)');
        await click('card');
        await check();
        await evaluate('card.style.height="750px"');
        await until("measure().marker");
        await check();
      }
    });
    await t.test('空位刚好够放操作条时让出边距', async () => {
      await evaluate('launch(0, 100, 1480, 700)');
      await click('card');
      await evaluate('card.style.top = (bar().getBoundingClientRect().height + 4) + "px"');
      await evaluate('scrollTo(0, 1)');
      await check();
    });
    await t.test('选区接近整窗时仍能取消，缩放后不越出可视窗口', async () => {
      await evaluate('launch(0, 0, 1000, 790)');
      await click('card');
      await send('Emulation.setPageScaleFactor',{pageScaleFactor:1.5});
      assert.ok((await layout()).reachable);
      await send('Emulation.setPageScaleFactor',{pageScaleFactor:1});
      await viewport(320,580);
      assert.ok((await layout()).reachable);
      await click('picker.querySelector("[data-action=cancel]")');
      assert.equal(await evaluate('!!document.querySelector("#byok-region-host")'), false);
    });
  });
});
