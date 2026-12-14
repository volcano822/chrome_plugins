import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readSite, writeSite } from '../lib/site-reading.js';
import { withBrowser } from './ui-browser.mjs';

test('只允许布局标签、固定类名和直接父子结构，限制层数和长度', () => {
  const { validSelector } = globalThis.byokRegionSelectors;
  const prefix = 'article.article-content>'.repeat(15); // 360 个字符
  for (const selector of [
    'article', 'main > article > section.post-body', 'div.markdown-body', 'aside.sidebar',
    'article>div.entry-content', prefix + 'header.main-page-content'
  ]) assert.equal(validSelector(selector), true, selector);
  for (const selector of [
    '', null, ['article'], 'body', 'html>main', '*', 'form', 'article#alice', 'div[data-user]',
    'section.account-9372', 'article.person-alice', 'div.content.private', 'div.content\\31',
    'main p', 'main + p', 'main ~ p', 'main,aside', 'p:nth-child(1)', 'article:has(p)',
    'main >> p', 'main > ', 'p\n', Array(17).fill('p').join('>'),
    prefix + 'article.main-page-content'
  ]) assert.equal(validSelector(selector), false, String(selector));
});

test('只为唯一的当前节点生成规则，不能按身份、兄弟位置或可见性消歧', async () => {
  await withBrowser('region-selectors', async ({ evaluate }) => {
    await evaluate(readFileSync(new URL('../lib/region-selectors.js', import.meta.url), 'utf8'));
    await evaluate(`
      document.body.innerHTML = '<main><section id="user-123" class="person-alice post-body">' +
        '<p>A</p><p hidden>B</p></section><section>Other</section><div>Target</div></main>' +
        '<aside><div>Other</div></aside>';
      window.pick = s => byokRegionSelectors.selectorFor(document.querySelector(s));
    `);
    assert.equal(await evaluate("pick('section')"), 'section.post-body');
    await evaluate("document.querySelector('p[hidden]').remove()");
    assert.equal(await evaluate("pick('p')"),'section.post-body > p','保留结构信息，避免误选其他页面的唯一短段落');
    await evaluate("document.querySelector('section').insertAdjacentHTML('beforeend','<p hidden>B</p>')");
    assert.equal(await evaluate("pick('p')"), '');
    assert.match(await evaluate("pick('main div')"), /^main *> *div$/);
    assert.equal(await evaluate("pick('body')"), '');
    await evaluate("document.querySelector('section').after(document.querySelector('section').cloneNode(true))");
    assert.equal(await evaluate("pick('section')"), '');
    assert.equal(await evaluate("byokRegionSelectors.selectorFor(document.createElement('article'))"), '');
    await evaluate(`
      const chain = '<div>'.repeat(15) + '<p>Text</p>' + '</div>'.repeat(15);
      document.body.innerHTML = '<main>' + chain + '</main><aside>' + chain + '</aside>';
    `);
    assert.equal(await evaluate("pick('p')"), '', '需要 17 层才能唯一确定的节点不可保存');
  });
});

// 模拟 chrome.storage.local 的异步、按键读写和结构化复制。
const origin = 'https://example.org:8443';
const empty = { include: '', exclude: [], revision: '' };
const defaults = { days: 0, memoryRevision: '', policy: { mode: 'inherit' } };
const storage = new Map();
globalThis.chrome = {
  storage: { local: {
    async get(key) { return { [key]: structuredClone(storage.get(key)) }; },
    async set(record) {
      for (const [key, value] of Object.entries(record)) storage.set(key, structuredClone(value));
    },
    async remove(key) { storage.delete(key); }
  } }
};
test.beforeEach(() => storage.clear());

test('单卡规则只接受随机盐、指纹和白名单组选择器，不能当作 CSS 使用', async () => {
  const { validSelector, parseCardRule } = globalThis.byokRegionSelectors;
  const salt = 'a'.repeat(32), hash = '0'.repeat(64);
  const prefix = 'card:v1:' + salt + ':' + hash + ':';
  for (const selector of ['main > ul', 'section > ol', 'div.content', 'article>section']) {
    const rule = prefix + selector;
    assert.equal(validSelector(rule), false);
    assert.deepEqual(parseCardRule(rule), {salt, hash, selector});
  }
  const rule = prefix + 'main > ul';
  for (const invalid of [
    null, {}, rule.replace('v1','v2'), rule.replace(salt,salt.toUpperCase()),
    rule.replace(hash,hash.slice(1)), rule + '\n', prefix + 'main', prefix + 'div > li',
    prefix + 'body', prefix + 'ul.private', prefix + 'main>div:has(a)', prefix + 'ul[data-id]',
    prefix + 'section.' + 'content.'.repeat(49) + 'content'
  ]) {
    assert.equal(parseCardRule(invalid), null, String(invalid));
    await assert.rejects(writeSite(origin, 'include', invalid));
  }
  await writeSite(origin, 'include', rule);
  await writeSite(origin, 'exclude', prefix + 'main > ol');
  const saved = await readSite(origin);
  assert.equal(saved.include, rule);
  assert.deepEqual(saved.exclude, [prefix + 'main > ol']);
  await writeSite(origin, 'reset');
  assert.equal(storage.size, 0);
});

test('按协议、主机和端口隔离，只有明确保存才写入，重置删除整个来源键', async () => {
  assert.deepEqual(await readSite(origin), { ...empty, ...defaults });
  assert.equal(storage.size, 0);
  const first = await writeSite(origin, 'include', 'section.post-body');
  assert.ok(first.revision);
  assert.deepEqual(first, { include: 'section.post-body', exclude: [], revision: first.revision });
  for (const other of ['https://example.org', 'http://example.org:8443', 'https://sub.example.org:8443']) {
    assert.deepEqual(await readSite(other), { ...empty, ...defaults });
  }
  const second = await writeSite(origin, 'exclude', 'aside');
  assert.notEqual(second.revision, first.revision);
  assert.deepEqual(second, { include: 'section.post-body', exclude: ['aside'], revision: second.revision });
  assert.deepEqual(await readSite(origin), { ...second, ...defaults });
  assert.deepEqual(await writeSite(origin, 'reset'), empty);
  assert.deepEqual(await readSite(origin), { ...empty, ...defaults });
  assert.equal(storage.size, 0);
});

test('并行排除、替换正文和随后读取不会丢掉先前提交的修改', async () => {
  const [a, b, c, d, current] = await Promise.all([
    writeSite(origin, 'include', 'main'), writeSite(origin, 'exclude', 'aside'),
    writeSite(origin, 'exclude', 'nav'), writeSite(origin, 'include', 'article'), readSite(origin)
  ]);
  assert.equal(new Set([a.revision, b.revision, c.revision, d.revision]).size, 4);
  assert.deepEqual(current, { include: 'article', exclude: ['aside', 'nav'], revision: d.revision, ...defaults });
  await Promise.all([writeSite(origin, 'reset'), writeSite(origin, 'exclude', 'footer')]);
  assert.deepEqual((await readSite(origin)).exclude, ['footer']);
});

test('排除上限按不同规则计算，超限后仍能保存正文', async () => {
  const exclude = ['nav', 'aside', 'header', 'footer', 'section', 'div', 'ol', 'ul', 'figure', 'table'];
  await Promise.all(exclude.map(s => writeSite(origin, 'exclude', s)));
  const full = await writeSite(origin, 'exclude', 'nav');
  assert.deepEqual(full.exclude, exclude);
  await assert.rejects(writeSite(origin, 'exclude', 'blockquote'), /10/);
  assert.deepEqual(await readSite(origin), { ...full, ...defaults });
  assert.deepEqual((await writeSite(origin, 'include', 'article')).exclude, exclude);
});

test('拒绝非精确来源、未知操作和任意 CSS，原规则保持不变', async () => {
  const initial = await writeSite(origin, 'include', 'article');
  for (const bad of [null, 'null', {}, 'file:///tmp', 'ftp://example.org', 'https://u@example.org',
    origin + '/', origin + '/alice', origin + '?q=x', origin + '#x']) {
    await assert.rejects(readSite(bad));
    await assert.rejects(writeSite(bad, 'include', 'main'));
  }
  await assert.rejects(writeSite(origin, 'once', 'main'));
  await assert.rejects(writeSite(origin, 'include', 'body'));
  await assert.rejects(writeSite(origin, 'exclude', 'main:has([data-user])'));
  assert.deepEqual(await readSite(origin), { ...initial, ...defaults });
  assert.equal(storage.size, 1);
});

test('已保存规则损坏时阻止读取和追加，允许明确重置', async () => {
  const initial = await writeSite(origin, 'include', 'article');
  const [key] = storage.keys();
  for (const patch of [{ include: 'body' }, { exclude: ['[data-user]'] }, { revision: '' }]) {
    storage.set(key, { ...initial, ...patch });
    await assert.rejects(readSite(origin));
    await assert.rejects(writeSite(origin, 'include', 'main'));
  }
  assert.deepEqual(await writeSite(origin, 'reset'), empty);
  assert.deepEqual(await readSite(origin), { ...empty, ...defaults });
});
