import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BUILTIN_GLOSSARIES } from '../lib/builtin-terms.js';
import { createGlossaryMatcher, normalizeGlossary, restoreTerms } from '../lib/glossary.js';
import { test, summary } from './harness.mjs';

const all = BUILTIN_GLOSSARIES.flatMap(group => group.entries);
const lookup = createGlossaryMatcher({ presets: ['ai', 'dev', 'finance'] }, 'zh-CN');

test('预置词按领域分组，所有英文词条合法、跨组无重复', () => {
  assert.deepEqual(BUILTIN_GLOSSARIES.map(group => group.id), ['ai', 'dev', 'finance']);
  for (const group of BUILTIN_GLOSSARIES) {
    assert.ok(group.label.trim() && group.entries.length);
    assert.deepEqual(normalizeGlossary({ entries: group.entries, presets: [] }).entries, group.entries);
  }
  const seen = new Set();
  for (const { source, target, targetLang } of all) {
    assert.equal(targetLang, 'zh-CN');
    assert.match(source, /[a-z]/i);
    assert.match(target, /\p{Script=Han}/u);
    assert.ok(!seen.has(source.toLowerCase()), '重复词条 ' + source);
    seen.add(source.toLowerCase());
  }
});

test('每个预置词都能单独命中，也能在带标点的句中还原', () => {
  for (const { source, target } of all) {
    assert.equal(lookup(source.toUpperCase()).direct, target, source);
    const result = lookup('Read about ' + source + '.');
    assert.equal(restoreTerms(result.text, result.terms), 'Read about ' + target + '.', source);
  }
});

test('切换分组只启用选中的词条，缓存不会沿用其他分组的译法', () => {
  for (let mask = 0; mask < (1 << BUILTIN_GLOSSARIES.length); mask++) {
    const presets = BUILTIN_GLOSSARIES.filter((_, i) => mask & (1 << i)).map(group => group.id);
    const match = createGlossaryMatcher({presets}, 'zh-CN');
    for (const {id, entries} of BUILTIN_GLOSSARIES) {
      for (const {source, target} of entries) {
        assert.equal(match(source).direct, presets.includes(id) ? target : null, presets.join(',') + ' · ' + source);
      }
    }
  }
});

test('沿用示例中的技术译法，只对明确的模型语境固定 inference', () => {
  const rows = readFileSync(new URL('../examples/glossary-zh-CN.tsv', import.meta.url), 'utf8');
  const defaults = createGlossaryMatcher({}, 'zh-CN');
  for (const row of rows.trim().split(/\r?\n/)) {
    const [source, target] = row.split('\t');
    if (source === 'inference') assert.equal(defaults('model inference').direct, '模型' + target);
    else assert.equal(defaults(source).direct, target, source);
  }
});

test('技术短语、复数和重叠词优先使用完整译法，财报组按需开启', () => {
  const defaults = createGlossaryMatcher({}, 'zh-CN');
  assert.equal(defaults('AI agents、context windows、pull requests').direct, '智能体、上下文窗口、合并请求');
  assert.equal(defaults('supervised fine-tuning').direct, '监督微调');
  assert.equal(defaults('free cash flow').direct, null);
  assert.equal(lookup('Free Cash Flow、earnings per share').direct, '自由现金流、每股收益');
});

test('日常多义词、标识符和网址不会套用专业译法', () => {
  const text = 'agent, token, model, inference, window, review, PR, stock, short, long, interest. ' +
    'API_agent, my_context window, code reviewer, https://example.org/fine-tuning';
  assert.deepEqual(lookup(text), { text, terms: [], direct: null });
});

summary('builtin-terms-test');
