/* 用本机返回的空文档启用 Web Crypto。测试不访问卡片链接。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { withBrowser } from './ui-browser.mjs';

await withBrowser('card-links', async ({ send, handlers, until, evaluate }) => {
  handlers.set('Fetch.requestPaused', async ({ requestId }) => {
    await send('Fetch.fulfillRequest', { requestId, responseCode: 200,
      responseHeaders:[{name:'Content-Type',value:'text/html'}],
      body:Buffer.from('<!doctype html><body>').toString('base64') });
  });
  await send('Fetch.enable');
  await send('Page.navigate', {url:'https://cards.invalid/index'});
  await until("location.hostname === 'cards.invalid' && document.readyState === 'complete'");
  for (const name of ['region-selectors', 'card-regions']) {
    await evaluate(readFileSync(new URL('../lib/' + name + '.js', import.meta.url), 'utf8'));
  }
  await evaluate(`
    window.api = byokCardRegions;
    window.fixture = () => {
      document.body.innerHTML = '<main><section><ul class="account-alice">' +
        '<li><h2><a href="/other">Other</a></h2></li>' +
        '<li><article><p><a href="/category">Topic</a></p>' +
        '<a href="/reading/alpha?account=alice#top"><div><h3>Demo title</h3></div></a>' +
        '</article></li></ul></section></main>';
      window.group = document.querySelector('ul');
      window.item = group.lastElementChild;
      window.title = item.querySelector('h3');
      window.link = title.closest('a');
    };
    window.save = async () => {
      fixture();
      window.saved = await api.ruleFor(item);
      window.lookup = await api.resolve(saved.rule);
    };
  `);

  await test('识别列表及文章组，不能用于导航和主栏', async () => {
    await evaluate('fixture()');
    assert.ok(await evaluate('api.groupFor(title).item===item && api.groupFor(link).group===group'));
    assert.equal(await evaluate('api.groupFor(item).items.length'),2);
    assert.equal(await evaluate('api.signature(item)'), 'https://cards.invalid/reading/alpha');
    assert.equal(await evaluate('api.signature(group.firstElementChild)'), 'https://cards.invalid/other');
    await evaluate(`document.body.innerHTML='<main><div>' +
      '<article><h2><a href="/one">One</a></h2></article>' +
      '<article><a href="/two"><h3>Two</h3></a></article></div></main>'`);
    assert.equal(await evaluate("api.groupFor(document.querySelector('h2')).items.length"),2);
    await evaluate("document.querySelector('div').outerHTML='<nav>'+document.querySelector('div').outerHTML+'</nav>'");
    assert.equal(await evaluate("api.groupFor(document.querySelector('h2'))"),null);
    await evaluate("document.querySelector('main').innerHTML=document.querySelector('div').innerHTML");
    assert.equal(await evaluate("api.groupFor(document.querySelector('h2'))"),null);
  });

  await test('单卡规则不含链接、原文或位置，随机加盐，重排和更改查询不影响匹配',async()=>{
    await evaluate('save()');
    const rule = await evaluate('saved.rule');
    assert.match(rule,/^card:v1:[a-f0-9]{32}:[a-f0-9]{64}:section > ul$/);
    assert.notEqual(await evaluate('api.ruleFor(item).then(s=>s.rule)'),rule);
    assert.ok(await evaluate("group.prepend(item); link.href='/reading/alpha?changed#other'; saved.current() && lookup.current()"));
    assert.ok(await evaluate("api.resolve(saved.rule).then(r=>r.current() && r.matches.size===1 && r.matches.has(item))"));
    assert.ok(await evaluate("!document.documentElement.outerHTML.includes(saved.rule)"));
    await evaluate("link.href='https://other.invalid/reading/alpha'");
    assert.ok(await evaluate('!saved.current() && !lookup.current()'));
    assert.equal(await evaluate('api.resolve(saved.rule).then(r=>r.matches.size)'),0);
  });

  await test('同链接隐藏副本不能消歧，解析时保留全部命中供排除',async()=>{
    await evaluate("save()");
    await evaluate("window.copy=item.cloneNode(true); copy.hidden=true; group.append(copy)");
    assert.ok(await evaluate('!saved.current() && !lookup.current()'));
    assert.equal(await evaluate('api.ruleFor(item)'),null);
    assert.ok(await evaluate('api.resolve(saved.rule).then(r=>r.matches.size===2 && r.matches.has(copy) && r.matches.has(item))'));
    await evaluate("copy.remove(); group.after(group.cloneNode(true))");
    assert.ok(await evaluate('!saved.current() && !lookup.current()'));
    assert.ok(await evaluate("api.resolve(saved.rule).then(r=>!r.current())"));
  });

  await test('超长列表不截取前半段来确认唯一性，原有单卡规则暂停',async()=>{
    await evaluate('save()');
    await evaluate(`
      for (let i=2; i<201; i++) {
        const next=item.cloneNode(true);
        next.querySelector('article > a').href='/item/'+i;
        group.append(next);
      }
    `);
    assert.equal(await evaluate('api.ruleFor(item).then(r=>!!r)'),false);
    assert.equal(await evaluate('lookup.current()'),false);
    assert.ok(await evaluate('api.resolve(saved.rule).then(r=>!r.current() && !r.matches.size)'));
  });

  await test('失效、变化或不明确的主链接不允许保存',async()=>{
    for (const value of ['','#anchor','?id=alice','https://user:pass@cards.invalid/story','mailto:alice@example.org','javascript:void(0)']) {
      await evaluate("fixture();link.setAttribute('href',"+JSON.stringify(value)+")");
      assert.equal(await evaluate('api.signature(item)'), '', value);
      assert.equal(await evaluate('api.ruleFor(item)'),null);
    }
    await evaluate("fixture();item.insertAdjacentHTML('beforeend','<a href=/more><h3>More</h3></a>')");
    assert.equal(await evaluate('api.ruleFor(item)'),null);
    await evaluate("fixture();window.pending=api.ruleFor(item);link.href='/changed'");
    assert.ok(await evaluate("pending.then(r=>!r || !r.current())"));
    await evaluate('save()');
    await evaluate("link.removeAttribute('href')");
    assert.ok(await evaluate("api.resolve(saved.rule).then(r=>!r.current())"));
  });

  await test('替换、移除、后来出现的容器必须重验，损坏的规则不能退回普通 CSS',async()=>{
    await evaluate('save()');
    await evaluate('item.replaceWith(item.cloneNode(true))');
    assert.ok(await evaluate("!lookup.current() && !saved.current()"));
    await evaluate("group.remove(); api.resolve(saved.rule).then(r=>{window.emptyResult=r})");
    assert.ok(await evaluate('emptyResult.current() && emptyResult.matches.size===0'));
    await evaluate("document.querySelector('section').append(group)");
    assert.equal(await evaluate('emptyResult.current()'),false);
    assert.ok(await evaluate("api.resolve('main').then(r=>!r.current() && !r.matches.size)"));
  });
});
