import assert from 'node:assert/strict';
import {
  chunkItems,
  estimateMaxTokens,
  isTranslatable,
  normalizeText,
  splitLongText
} from '../lib/text.js';
import { test, summary } from './harness.mjs';

console.log('text');

test('normalizeText 折叠空白', () => {
  assert.equal(normalizeText('  a\n\tb   c  '), 'a b c');
  assert.equal(normalizeText('a\u00a0b'), 'a b');
});

test('纯数字/符号不翻译', () => {
  assert.equal(isTranslatable('12345'), false);
  assert.equal(isTranslatable('——'), false);
  assert.equal(isTranslatable(''), false);
});

test('中英文可翻译', () => {
  assert.equal(isTranslatable('你好'), true);
  assert.equal(isTranslatable('Hello'), true);
  assert.equal(isTranslatable('第 3 章'), true);
});

test('超长文本不进入单段队列', () => {
  assert.equal(isTranslatable('a'.repeat(6001)), false);
});

test('chunkItems 遵守字符上限', () => {
  const items = [
    { id: '1', text: 'a'.repeat(800) },
    { id: '2', text: 'b'.repeat(800) },
    { id: '3', text: 'c'.repeat(800) }
  ];
  const batches = chunkItems(items, 1800, 20);
  assert.equal(batches.length, 2);
  assert.equal(batches[0].length, 2);
  assert.equal(batches[1].length, 1);
});

test('chunkItems 遵守条数上限', () => {
  const items = Array.from({ length: 25 }, (_, i) => ({ id: String(i), text: 'word ' }));
  const batches = chunkItems(items, 10000, 20);
  assert.equal(batches.length, 2);
  assert.equal(batches[0].length, 20);
  assert.equal(batches[1].length, 5);
});

test('单条超限文本独占一批', () => {
  const items = [
    { id: '1', text: 'a'.repeat(10) },
    { id: '2', text: 'b'.repeat(3000) }
  ];
  const batches = chunkItems(items, 1800, 20);
  assert.equal(batches.length, 2);
  assert.equal(batches[1].length, 1);
});

test('空输入返回空批次', () => {
  assert.deepEqual(chunkItems([], 1800, 20), []);
  assert.deepEqual(chunkItems(null, 1800, 20), []);
});

test('splitLongText 拼回原文', () => {
  const src = ('这是一句测试文本。'.repeat(300)).slice(0, 3000);
  const parts = splitLongText(src, 1200);
  assert.ok(parts.length > 1);
  assert.equal(parts.join(''), src);
});

test('estimateMaxTokens 有上下界', () => {
  assert.ok(estimateMaxTokens(10, 'zh-CN') >= 512);
  assert.ok(estimateMaxTokens(100000, 'en') <= 8192);
});

summary('text-test');