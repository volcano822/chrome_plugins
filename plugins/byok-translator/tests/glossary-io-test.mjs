import assert from 'node:assert/strict';
import { test, summary } from './harness.mjs';
import { parseTerms, serializeTerms } from '../lib/glossary-io.js';

const term = (source, target = '译文') => ({source, target, targetLang:'zh-CN'});
const entries = [
  term('quote "test"', '带逗号, 和 "引号"'),
  {...term('quote "test"', '仅此站点'), origin:'https://example.com:8080'},
  {source:'Open, close', target:'開く', targetLang:'ja'},
  term('=SUM(A1,A2)', '+command'), term('-2', '@name'), term("'=保留单引号", "''"),
  term('＠全角', '＋公式')
];

for (const format of ['tsv','csv','json']) {
  test(format + ' 往返保留来源、语言、引号、分隔符、公式前缀，兼容 UTF-8 BOM', () => {
    const output = serializeTerms(entries,format);
    assert.deepEqual(parseTerms(output,format),entries);
    assert.deepEqual(parseTerms('\ufeff' + output,format),entries);
    assert.deepEqual(parseTerms(serializeTerms([],format),format),[]);
    assert.doesNotMatch(serializeTerms([{...term('a'), apiKey:'DO_NOT_EXPORT'}],format), /DO_NOT_EXPORT/);
  });
}

test('CSV、TSV 表格公式开头按文本导出，包括全角前缀', () => {
  for (const format of ['csv','tsv']) {
    const output = serializeTerms(entries,format);
    for (const prefix of ['=', '+', '-', '@', '＠', '＋']) {
      assert.ok(output.includes("'" + prefix), '应转义 ' + prefix);
    }
    assert.doesNotMatch(output, /(?:^|[,\t])"?[=+\-@＠＋]/m);
  }
});

test('读入带引号和换行符的表格，允许三列无站点的全局术语', () => {
  const csv = 'source,target,targetLang,origin\r\n"Say ""hi"", John",你好,zh-CN,https://docs.example\r\n';
  assert.deepEqual(parseTerms(csv,'csv'),[{...term('Say "hi", John','你好'),origin:'https://docs.example'}]);
  assert.deepEqual(parseTerms('source\ttarget\ttargetLang\nhello\t你好\tzh-CN\n','tsv'),[term('hello','你好')]);
  assert.deepEqual(parseTerms('hello,你好,zh-CN,','csv'),[term('hello','你好')]);
});

test('拒绝字段内换行、未闭合引号、列缺失、非法站点和文件内重复，不能截断为有效子集', () => {
  const header = 'source,target,targetLang,origin\nhello,你好,zh-CN,\n';
  for (const bad of ['a,"line\nbreak",zh-CN,','"foo,bar,zh-CN,','"x"y,z,zh-CN,',
    'fo"o,bar,zh-CN,', 'a,b,zh-CN', 'a,b,zh-CN,,c', 'a,b,no,', 'HELLO,你,zh-CN,',
    'a,b,zh-CN,https://example.com/secret', 'a,b,zh-CN, ', 'a,\tb,zh-CN,']) {
    assert.throws(() => parseTerms(header + bad,'csv'),bad);
  }
  assert.throws(() => parseTerms('one\ttwo\tzh-CN\nthree\t"four\nfive"\tzh-CN','tsv'));
});

test('JSON 严格检查结构、长度和范围，不接收设置文件或错误拼写的范围字段', () => {
  for (const bad of [null, {}, 'x', {entries}, [term('ok'),null], [term('\nstart')], [term('x','end\r')],
    [{...term('x'),origin:null}], [{...term('x'),orign:'https://example.com'}], [term('x'.repeat(81))],
    Array.from({length:501},(_,i) => term('词' + i))]) {
    assert.throws(() => parseTerms(JSON.stringify(bad),'json'));
  }
  assert.throws(() => parseTerms('[broken','json'));
  assert.throws(() => parseTerms('[]','txt'));
  assert.throws(() => serializeTerms(entries,'xml'));
});

summary('glossary-io-test');
