import assert from 'node:assert/strict';
import {
  wordToken,
  isWordToken,
  dictionaryCandidates,
  normalizePos,
  normalizeWordEntries
} from '../lib/word.js';

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error(`    ${error.message}`);
  }
}

const entries = [
  {
    word: 'delivers',
    phonetics: [],
    meanings: [
      {
        partOfSpeech: 'verb',
        definitions: [
          {
            definition: 'To set free from restraint or danger.',
            example: 'deliver a captive from the prison'
          },
          {
            definition: 'To bring or transport something to its destination.',
            example: 'deliver a package; deliver the mail'
          },
          {
            definition: 'To hand over or surrender (someone or something) to another.',
            example: 'deliver the thief to the police'
          }
        ]
      }
    ]
  }
];

const phoneticEntries = [
  {
    word: 'deliver',
    phonetic: '/dɪˈlɪvə(ɹ)/',
    phonetics: [{ text: '/dɪˈlɪvə(ɹ)/' }]
  }
];

console.log('word');

test('识别单词并去掉首尾标点', () => {
  assert.equal(wordToken('  delivers. '), 'delivers');
  assert.equal(isWordToken('don’t'), true);
});

test('多词、中文和过短内容不进入单词模式', () => {
  assert.equal(isWordToken('The company'), false);
  assert.equal(isWordToken('交付'), false);
  assert.equal(isWordToken('a'), false);
});

test('屈折变化生成原形候选', () => {
  assert.deepEqual(dictionaryCandidates('delivers'), ['delivers', 'deliver']);
  assert.ok(dictionaryCandidates('studies').includes('study'));
  assert.ok(dictionaryCandidates('running').includes('run'));
});

test('词性缩写归一化', () => {
  assert.equal(normalizePos('verb'), 'v.');
  assert.equal(normalizePos('adjective'), 'adj.');
});

test('按上下文把 transport 义排到第一位', () => {
  const data = normalizeWordEntries(entries, phoneticEntries, 'delivers', 'The company delivers packages worldwide.');
  assert.equal(data.definitions[0].meaning, 'To bring or transport something to its destination.');
});

test('音标可以从原形词条补齐', () => {
  const data = normalizeWordEntries(entries, phoneticEntries, 'delivers', 'The company delivers packages worldwide.');
  assert.equal(data.phonetic, '/dɪˈlɪvə(ɹ)/');
});

test('例句优先使用页面语境', () => {
  const data = normalizeWordEntries(entries, phoneticEntries, 'delivers', 'The company delivers packages worldwide.');
  assert.equal(data.example, 'The company delivers packages worldwide.');
});

test('没有词义时返回 null', () => {
  assert.equal(normalizeWordEntries([], [], 'delivers', ''), null);
});

console.log(`word-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);