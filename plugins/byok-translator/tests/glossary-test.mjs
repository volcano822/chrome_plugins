import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { normalizeGlossary, glossaryFor, createGlossaryMatcher, restoreTerms } from '../lib/glossary.js';
import { test, summary } from './harness.mjs';

const entry = (source, target = '固定译文', targetLang = 'zh-CN') => ({ source, target, targetLang });
const match = (...entries) => createGlossaryMatcher({ entries, presets: [] }, 'zh-CN');
const unchanged = text => ({ text, terms: [], direct: null });

test('新安装和旧版配置默认启用 AI 和开发词库，保留原来的总开关与个人词条', () => {
  assert.deepEqual(normalizeGlossary(), { revision: '', enabled: true, entries: [], presets: ['ai','dev'] });
  assert.deepEqual(normalizeGlossary({
    revision: 'rev-1', enabled: false, entries: [{ ...entry(' Pull   Request ', ' 合并请求 '), other: 1 }]
  }), { revision: 'rev-1', enabled: false, entries: [entry('Pull Request', '合并请求')], presets: ['ai','dev'] });
});

test('分组开关允许全关，拒绝无效组、重复组和任意嵌入数据', () => {
  for (const presets of [null, true, 'ai', {}, ['unknown'], ['ai','ai'], [1], [{id:'dev'}]]) {
    assert.throws(() => normalizeGlossary({presets}), /预置/);
  }
  assert.deepEqual(normalizeGlossary({presets:[]}).presets,[]);
  assert.deepEqual(normalizeGlossary({presets:['finance','dev']}).presets,['dev','finance']);
});

test('默认词条仅在简体中文生效，按组使用，不干扰其他语言', () => {
  const lookup = createGlossaryMatcher({},'zh-CN');
  assert.equal(lookup('Pull Request，context window').direct,'合并请求，上下文窗口');
  assert.deepEqual(lookup('free cash flow'),unchanged('free cash flow'));
  const finance = createGlossaryMatcher({presets:['finance']},'zh-CN');
  assert.equal(finance('Free cash flow').direct,'自由现金流');
  assert.deepEqual(finance('pull request'),unchanged('pull request'));
  for (const lang of ['ja','en','zh-TW']) {
    assert.deepEqual(createGlossaryMatcher({},lang)('pull request'),unchanged('pull request'));
  }
  for (const glossary of [{enabled:false},{presets:[]}]) {
    assert.deepEqual(createGlossaryMatcher(glossary,'zh-CN')('pull request'),unchanged('pull request'));
  }
});

test('同名个人译法优先，较长短语仍优先，预置词不占用 500 条个人额度', () => {
  const entries = [entry('PULL   request','拉取请求'),entry('pull request template','拉取模板'),entry('context','语境')];
  while (entries.length < 500) entries.push(entry('custom ' + entries.length));
  const lookup = createGlossaryMatcher({entries},'zh-CN');
  assert.equal(lookup('Pull REQUEST / pull request template / context window').direct,'拉取请求 / 拉取模板 / 上下文窗口');
  assert.equal(lookup('custom 499').direct,'固定译文');
  assert.equal(createGlossaryMatcher({entries:[]},'zh-CN')('Pull request').direct,'合并请求');
});

test('同名术语按精确来源和目标语言绑定，本站优先于全局，全局优先于预置', () => {
  const origin = 'https://docs.example:8080';
  const scoped = {...entry('PULL REQUEST', '本站'), origin};
  const global = entry('pull  request', '全局');
  const other = {...entry('pull request', '另一站'), origin:'http://docs.example:8080'};
  const secret = {...entry('private', '仅本站'), origin};
  for (const entries of [[scoped,global], [global,scoped]]) {
    const full = normalizeGlossary({entries:[...entries,other,secret,entry('pull request','別の言語','ja')]});
    const active = glossaryFor(full, 'zh-CN', origin);
    assert.deepEqual(active.entries, [scoped,secret]);
    const lookup = createGlossaryMatcher(structuredClone(active),'zh-CN');
    assert.equal(lookup('pull Request, private').direct,'本站, 仅本站');
    assert.equal(createGlossaryMatcher(full,'zh-CN',other.origin)('Pull request').direct,'另一站');
    for (const site of ['https://docs.example','https://docs.example:8081','https://sub.docs.example:8080',undefined]) {
      const book = glossaryFor(full,'zh-CN',site);
      assert.deepEqual(book.entries,[entry('pull request','全局')]);
      assert.deepEqual(createGlossaryMatcher(book,'zh-CN')('private'),unchanged('private'));
      assert.equal(createGlossaryMatcher(full,'zh-CN',site)('Pull Request').direct,'全局');
    }
    assert.equal(createGlossaryMatcher(active,'zh-CN','https://other.example')('pull request').direct,'合并请求');
  }
  const siteOnly = normalizeGlossary({entries:[scoped],presets:[]});
  assert.equal(glossaryFor(siteOnly,'zh-CN'),null);
  assert.deepEqual(createGlossaryMatcher(siteOnly,'zh-CN')('pull request'),unchanged('pull request'));
});

test('旧词表缺省开关时仍按来源合并，快照不带无关字段或未经校验的网址', () => {
  const origin = 'https://docs.example';
  const site = {...entry('a word', '本站'), origin};
  const raw = {entries:[site,entry('A   Word','全局')],unused:'不应保留'};
  const current = glossaryFor(raw,'zh-CN',origin);
  assert.equal(createGlossaryMatcher(current,'zh-CN')('a word').direct, '本站');
  const other = glossaryFor(raw,'zh-CN',origin + '/path?secret=value');
  assert.equal(createGlossaryMatcher(other,'zh-CN')('A word').direct, '全局');
  assert.doesNotMatch(JSON.stringify(other), /secret|不应保留|docs.example|本站/);
});

test('拒绝非法来源和同站同语言重复，作用域共用 500 条上限', () => {
  const site = origin => ({...entry('sample'), origin});
  for (const origin of ['', null, false, 1, {}, 'example.org', 'file:///tmp', 'ftp://example.org',
      'https://foo:password@example.org', 'https://example.org/', 'https://example.org/path',
      'https://example.org?query', 'https://example.org#hash', 'https://EXAMPLE.org', 'https://example.org:443']) {
    assert.throws(() => normalizeGlossary({entries:[site(origin)]}), /站点/);
  }
  const origin = 'http://[::1]:8000';
  assert.deepEqual(normalizeGlossary({entries:[site(origin)]}).entries,[site(origin)]);
  assert.throws(() => normalizeGlossary({entries:[site(origin), {...site(origin),source:'SAMPLE'}]}), /重复/);
  const entries = Array.from({length:500}, (_,i) => site('https://example.org:' + (i + 1000)));
  assert.equal(normalizeGlossary({entries}).entries.length,500);
  assert.throws(() => normalizeGlossary({entries:[...entries,entry('sample')]}), /500/);
});

test('术语不能改写或伪造段落保护编号', () => {
  const lookup = match(entry('1','一'),entry('11','十一'),entry('build','构建'));
  const out = lookup('⟦1⟧ build ⟦11⟧ 1');
  assert.equal(restoreTerms(out.text,out.terms),'⟦1⟧ 构建 ⟦11⟧ 一');
  assert.deepEqual(lookup('⟦1⟧'),unchanged('⟦1⟧'));
  for (const item of [entry('⟦1⟧'),entry('a','⟦1⟧'),entry('⟦'),entry('b','⟧')]) {
    assert.throws(() => normalizeGlossary({entries:[item]}));
  }
});

test('校验字段、长度、目标语言和控制符，拒绝占位符注入', () => {
  for (const input of [null, [], 2, { enabled: 1 }, { revision: 1 }, { entries: {} }, { entries: Array(1) }]) {
    assert.throws(() => normalizeGlossary(input));
  }
  for (const item of [null, entry(1), entry(''), entry('abc', ' '), entry('x', 'y', 'no'),
    entry('x'.repeat(81)), entry('x','y'.repeat(161)), entry('a\nb'), entry('a','b\u202ec'),
    entry('a\u0000b'), entry('hello{{TERM_1}}'), entry('abc','{{EMAIL_1}}'), entry('{hello}'), entry('abc','}x')]) {
    assert.throws(() => normalizeGlossary({ entries: [item] }));
  }
  assert.equal(normalizeGlossary({ entries: [entry('x'.repeat(80),'y'.repeat(160))] }).entries.length, 1);
});

test('限 500 条，拒绝同一语言下大小写或空格不同的重复词条', () => {
  const entries = Array.from({ length:500 }, (_,i) => entry('term ' + i));
  assert.equal(normalizeGlossary({ entries }).entries.length,500);
  assert.throws(() => normalizeGlossary({ entries:[...entries, entry('overflow')] }), /500/);
  assert.throws(() => normalizeGlossary({ entries:[entry('pull request'),entry(' Pull  Request ')] }), /重复/);
});

test('按目标语言筛选，关闭后不替换，不把未命中术语返回给调用方', () => {
  const entries = [entry('Cloud', '云'),entry('CLOUD','クラウド','ja'),entry('unmatched','不可见')];
  assert.deepEqual(createGlossaryMatcher({ entries }, 'ja')('Cloud'), {
    text:'{{TERM_1}}', terms:[['{{TERM_1}}','クラウド']], direct:'クラウド'
  });
  assert.deepEqual(createGlossaryMatcher({entries,enabled:false},'zh-CN')('Cloud'),unchanged('Cloud'));
  assert.deepEqual(createGlossaryMatcher({entries},'en')('Cloud'),unchanged('Cloud'));
});

test('从左到右最长匹配，支持可变空白和重复出现，保留普通文字', () => {
  const lookup = match(entry('pull','拉取'),entry('pull request','合并请求'),entry('request changes','请求更改'));
  const out = lookup('Open a PULL\n   Request changes. Pull request, pull.');
  assert.deepEqual(out, {
    text:'Open a {{TERM_1}} changes. {{TERM_2}}, {{TERM_3}}.',
    terms:[['{{TERM_1}}','合并请求'],['{{TERM_2}}','合并请求'],['{{TERM_3}}','拉取']],
    direct:null
  });
  assert.equal(lookup('pull').text,'{{TERM_1}}');
});

test('单词边界适配中文、缩写及包含正则符号的技术词', () => {
  const lookup = match(entry('AI','人工智能'), entry('机器学习','ML'),entry('C++','CPP'),entry('.NET','.NET'));
  const out = lookup('他说AI技术和机器学习，C++ 与 .NET。');
  assert.equal(restoreTerms(out.text,out.terms), '他说人工智能技术和ML，CPP 与 .NET。');
  const input = 'SAID openAI ai2 AI_notes baïl aAié net c+';
  assert.deepEqual(lookup(input),unchanged(input));
  assert.equal(lookup(' AI，C++ / .NET！').direct,' 人工智能，CPP / .NET！');
  assert.equal(lookup('C++ 20').direct,null);
});

test('地址、邮箱、模板和隐私标记不被改写，不占用已有编号', () => {
  const lookup = match(entry('AI','人工智能'),entry('EMAIL','邮箱'),entry('TERM','术语'));
  const input = 'https://AI.dev/AI?x=AI www.AI.com/AI ai@AI.com {{EMAIL_1}} {{ AI }} {{TERM_1}} { { teRm _ 2 } }';
  assert.deepEqual(lookup(input),unchanged(input));
  const out = lookup(input + ' AI');
  assert.equal(out.text, input + ' {{TERM_3}}');
  assert.equal(restoreTerms(out.text,out.terms),input + ' 人工智能');
});

test('无协议的网址也受保护，技术词本身包含点号仍可命中', () => {
  const lookup = match(entry('AI','人工智能'),entry('Node.js','节点框架'));
  const input = 'docs.example.org/AI?lang=en，AI 和 Node.js。';
  const result = lookup(input);
  assert.equal(restoreTerms(result.text,result.terms),'docs.example.org/AI?lang=en，人工智能 和 节点框架。');
});

test('保留字母和编号带空格的原始标记，译文新标记可还原', () => {
  const lookup = match(entry('AI','人工智能'));
  const input = '{{t e r m _ 1}} AI';
  const { text, terms } = lookup(input);
  assert.equal(text, '{{t e r m _ 1}} {{TERM_2}}');
  assert.equal(restoreTerms('{{t e r m _ 1}} { { t e r m _ 2 } }',terms),'{{t e r m _ 1}} 人工智能');
});

test('严格还原，允许翻译时变换顺序、空格和大小写，拒绝遗失、复制或破损', () => {
  const { terms } = match(entry('one','一'), entry('two','二'))('one and two');
  assert.equal(restoreTerms('先{ { term _ 2 } }后{{ TERM_1 }}',terms),'先二后一');
  for (const text of ['{{TERM_1}}','{{TERM_1}} {{TERM_2}} {{term_1}}','{{TERM_1}} {TERM_2}','T1 T2']) {
    assert.equal(restoreTerms(text,terms),null);
  }
  assert.equal(restoreTerms('原样 {{TERM_1}}',[]),'原样 {{TERM_1}}');
  assert.equal(restoreTerms('{{TERM_1}} {{TERM_2}}',[['{{TERM_1}}','{{TERM_2}}'],['{{TERM_2}}','二']]),'{{TERM_2}} 二');
});

test('限制单段最大命中和标记膨胀，超限不泄出原文', () => {
  const lookup = match(entry('abcdefghijk'),entry('词'));
  assert.equal(lookup('abcdefghijk '.repeat(256)).terms.length,256);
  for (const text of ['abcdefghijk '.repeat(257),'词'.repeat(250)]) {
    assert.throws(() => lookup(text), e => e.code === 'GLOSSARY_LIMIT' && !e.message.includes('abcdefghijk'));
  }
});

test('隔离脚本可重复加载，长段切分不拆标记，不产生空片', () => {
  const script = readFileSync(new URL('../lib/term-tokens.js',import.meta.url),'utf8');
  const world = {};
  runInNewContext(script,world);
  const restore = world.byokRestoreTerms;
  runInNewContext(script,world);
  assert.equal(world.byokRestoreTerms, restore);
  const text = 'ABC{{TERM_123}} DEF';
  for (let limit=4;limit<15;limit++) assert.equal(world.byokTermChunkEnd(text,0,limit),3);
  assert.equal(world.byokTermChunkEnd(text,3,2),15);
  assert.equal(world.byokTermChunkEnd(text,3,12),15);
  assert.equal(world.byokTermChunkEnd(text,15,100),text.length);
  assert.equal(world.byokTermChunkEnd('No terms',1,2),3);
});

test('示例表格可以整批导入并直接使用全部译法', () => {
  const rows = readFileSync(new URL('../examples/glossary-zh-CN.tsv',import.meta.url),'utf8').trim().split(/\r?\n/);
  const entries = rows.map(line => {
    const fields = line.split('\t');
    assert.equal(fields.length,2);
    return entry(fields[0],fields[1]);
  });
  const lookup = match(...entries);
  assert.equal(entries.length,12);
  for (const row of entries) assert.equal(lookup(row.source).direct,row.target);
});

summary('glossary-test');
