/* 文件只交换自定义词条。用户确认前，解析和校验都不接触存储。 */
import { normalizeGlossary } from './glossary.js';

const columns = ['source', 'target', 'targetLang', 'origin'];
const formula = /^['=+\-@＝＋－＠]/u;

function separator(format) {
  if (format === 'csv') return ',';
  if (format === 'tsv') return '\t';
  throw new Error('请选择 CSV、TSV 或 JSON 术语文件。');
}

function cell(text) {
  // 公式和原有的前导单引号都加一个单引号，读取时只移除一层。
  if (formula.test(text)) text = "'" + text;
  return /[",;\t]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function serializeTerms(entries, format) {
  const clean = normalizeGlossary({ entries }).entries;
  if (format === 'json') return JSON.stringify(clean, null, 2);
  const sep = separator(format);
  const rows = clean.map(entry => columns.map(key => cell(entry[key] ?? '')).join(sep));
  return [columns.join(sep), ...rows].join('\r\n');
}

// 不允许词条内换行。按物理行读取，遇到未闭合的引号立即报错。
function readFields(line, sep, row) {
  const fields = [];
  let pos = 0;
  do {
    let text = '';
    if (line[pos] === '"') {
      pos++;
      while (true) {
        const close = line.indexOf('"', pos);
        if (close < 0) throw new Error('第 ' + row + ' 行引号未闭合，术语内不能换行。');
        text += line.slice(pos, close);
        pos = close + 1;
        if (line[pos] !== '"') break;
        text += '"';
        pos++;
      }
    } else {
      const start = pos;
      while (pos < line.length && line[pos] !== sep && line[pos] !== '"') pos++;
      text = line.slice(start, pos);
    }
    if (pos < line.length && line[pos] !== sep) throw new Error('第 ' + row + ' 行引号或分隔符有误。');
    fields.push(text.startsWith("'") && formula.test(text.slice(1)) ? text.slice(1) : text);
    if (fields.length > columns.length) throw new Error('第 ' + row + ' 行列数过多。');
    pos++;
  } while (pos <= line.length);
  return fields;
}

function parseTable(text, sep) {
  const entries = [];
  let width;
  for (const [index, line] of text.split(/\r\n?|\n/).entries()) {
    if (!line) continue;
    const fields = readFields(line, sep, index + 1);
    if (!width && [3,4].includes(fields.length)) {
      width = fields.length;
      if (fields.every((value,i) => value === columns[i])) continue;
    }
    if (fields.length !== width) {
      throw new Error('第 ' + (index + 1) + ' 行应依次填写原文、译文、目标语言和可选站点。');
    }
    const [source, target, targetLang, origin] = fields;
    const entry = { source, target, targetLang };
    if (origin) entry.origin = origin;
    entries.push(entry);
    if (entries.length > 500) throw new Error('最多导入 500 条自定义术语。');
  }
  return entries;
}

export function parseTerms(text, format) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('术语文件为空。');
  text = text.replace(/^\ufeff/, '');
  let entries;
  if (format === 'json') {
    try {
      entries = JSON.parse(text);
    } catch {
      throw new Error('JSON 格式错误，请检查术语文件。');
    }
    if (!Array.isArray(entries) || entries.some(item => !item || typeof item !== 'object' ||
        Object.keys(item).some(key => !columns.includes(key)))) {
      throw new Error('JSON 应为术语数组，字段为 source、target、targetLang 和可选的 origin。');
    }
  } else {
    entries = parseTable(text, separator(format));
  }
  return normalizeGlossary({ entries }).entries;
}
