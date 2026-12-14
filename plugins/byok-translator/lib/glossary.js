/* 术语只在本机匹配，翻译引擎只接收带标记的文本。 */
import { TARGET_LANGS } from './settings.js';
import { BUILTIN_GLOSSARIES } from './builtin-terms.js';
import './term-tokens.js';

export const restoreTerms = globalThis.byokRestoreTerms;
const LANGS = new Set(TARGET_LANGS.map(lang => lang.code));
const DEFAULT_PRESETS = ['ai', 'dev'];
const PRESETS = new Map(BUILTIN_GLOSSARIES.map(group => [group.id, group.entries]));
const presetTries = new Map();
const INVALID = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}{}｛｝⟦⟧]/u;

function field(value, name, max, row) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > max) throw new Error(`第 ${row} 条的${name}需填写 1 至 ${max} 个字符。`);
  if (INVALID.test(value)) throw new Error(`第 ${row} 条的${name}不能包含控制字符、花括号或编号括号。`);
  return text;
}

export function termKey({ source, targetLang, origin = '' }) {
  return JSON.stringify([origin, targetLang, source.trim().replace(/\s+/gu, ' ').toLowerCase()]);
}

export function normalizeGlossary(input = {}) {
  const { revision = '', enabled = true, entries = [], presets = DEFAULT_PRESETS } = input ?? {};
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof revision !== 'string' ||
      revision.length > 128 || INVALID.test(revision) || typeof enabled !== 'boolean' || !Array.isArray(entries)) {
    throw new Error('术语库格式不正确。');
  }
  if (!Array.isArray(presets) || presets.length > PRESETS.size ||
      new Set(presets).size !== presets.length || !presets.every(id => PRESETS.has(id))) {
    throw new Error('预置术语分组无效或重复。');
  }
  if (entries.length > 500) throw new Error('最多保存 500 条自定义术语。');
  const seen = new Set();
  const clean = Array.from(entries, (item, index) => {
    const row = index + 1;
    const source = field(item?.source, '原文', 80, row).replace(/\s+/gu, ' ');
    const target = field(item?.target, '译文', 160, row);
    const targetLang = item.targetLang;
    if (!LANGS.has(targetLang)) throw new Error(`第 ${row} 条的目标语言不受支持。`);
    const entry = { source, target, targetLang };
    if (item.origin !== undefined) {
      const { origin } = item;
      if (typeof origin !== 'string' || !/^https?:\/\//.test(origin) || origin.includes('*') ||
          !URL.canParse(origin) || new URL(origin).origin !== origin) {
        throw new Error(`第 ${row} 条的站点需为完整来源，例如 https://docs.example.com，可带端口。`);
      }
      entry.origin = origin;
    }
    const key = termKey(entry);
    if (seen.has(key)) throw new Error(`第 ${row} 条原文重复，请修改已有术语。`);
    seen.add(key);
    return entry;
  });
  return { revision, enabled, entries: clean, presets: [...PRESETS.keys()].filter(id => presets.includes(id)) };
}

// 会话快照只保留当前语言、当前来源的有效词条，预置词仍从扩展包读取。
export function glossaryFor(input, targetLang, origin) {
  if (!input) return null;
  const glossary = normalizeGlossary(input);
  if (!glossary.enabled) return null;
  const active = new Map();
  for (const entry of glossary.entries) {
    if (entry.targetLang !== targetLang || (entry.origin && entry.origin !== origin)) continue;
    const key = entry.source.toLowerCase();
    if (entry.origin || !active.has(key)) active.set(key, entry);
  }
  const presets = glossary.presets.filter(id => PRESETS.get(id).some(entry => entry.targetLang === targetLang));
  if (!active.size && !presets.length) return null;
  const snapshot = { ...glossary, entries: [...active.values()], presets };
  // 只有命中经过校验的站点词才绑定来源，绝不把未经校验的调用参数写进快照。
  if (snapshot.entries.some(entry => entry.origin)) snapshot.origin = origin;
  return snapshot;
}

// 邮箱和裸域名只在候选串的开头尝试匹配，避免长串中的点号触发重复扫描。
const TEMPLATE = /\{\s*\{[^{}]*\}\s*\}/;
const EMAIL = /(?<![\w.%+-])[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/;
const ADDRESS = /(?:https?:\/\/|ftp:\/\/|www\.|(?<![\w.-])(?:[\w-]+\.)+[a-z]{2,}(?=[:/?#]))[^\s<>"'，。！？、；（）{}]+/;
const PROTECTED = new RegExp([TEMPLATE, EMAIL, ADDRESS, /⟦\d+⟧/].map(re => re.source).join('|'), 'gi');
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const word = ch => ch && !CJK.test(ch) && /[\p{L}\p{N}\p{M}_]/u.test(ch);

function longest(root, chars, start) {
  if (/\s/u.test(chars[start])) return null;
  if (word(chars[start - 1]) && !CJK.test(chars[start])) return null;
  let node = root;
  let best = null;
  let end = start;
  while (end < chars.length) {
    let ch = chars[end++].toLowerCase();
    if (/\s/u.test(ch)) {
      ch = ' ';
      while (end < chars.length && /\s/u.test(chars[end])) end++;
    }
    node = node.children.get(ch);
    if (!node) break;
    if (node.target && (CJK.test(ch) || !word(chars[end]))) best = { target: node.target, end };
  }
  return best;
}

// 仅缓存扩展自带的词条，不跨批次保留个人词条和网页文字。
function termTrie({ presets, entries }, targetLang) {
  const cacheKey = targetLang + ':' + presets.join(',');
  if (!entries.length && presetTries.has(cacheKey)) return presetTries.get(cacheKey);
  const root = { children: new Map() };
  function add(entry) {
    if (entry.targetLang !== targetLang) return;
    let node = root;
    for (const char of entry.source) {
      const key = char.toLowerCase();
      if (!node.children.has(key)) node.children.set(key, { children: new Map() });
      node = node.children.get(key);
    }
    node.target = entry.target;
  }
  for (const id of presets) PRESETS.get(id).forEach(add);
  // 个人词条最后写入，覆盖同名译法，不影响其他更长的短语。
  entries.forEach(add);
  if (!entries.length) presetTries.set(cacheKey, root);
  return root;
}

// 从左到右，优先匹配当前位置最长的完整术语。
export function createGlossaryMatcher(glossary, targetLang, origin = glossary?.origin) {
  const active = glossaryFor(glossary, targetLang, origin);
  if (!active) return text => ({ text, terms: [], direct: null });
  const root = termTrie(active, targetLang);

  return text => {
    const reserved = new Set(Array.from(text.replace(/\s+/g, '').matchAll(/\{\{term_(\d+)\}\}/gi), hit => hit[1]));
    const terms = [];
    let seq = 0;
    let extra = 0;
    let masked = '';
    let direct = true;
    function literal(value) {
      masked += value;
      if (/[^\p{P}\s]/u.test(value)) direct = false;
    }
    function scan(part) {
      const chars = Array.from(part);
      let last = 0;
      for (let i = 0; i < chars.length;) {
        const hit = longest(root, chars, i);
        if (!hit) {
          i++;
          continue;
        }
        literal(chars.slice(last, i).join(''));
        do { seq++; } while (reserved.has(String(seq)));
        const marker = '{{TERM_' + seq + '}}';
        extra += Math.max(0, marker.length - (hit.end - i));
        if (terms.length >= 256 || extra > 2048) {
          const error = new Error('单段命中术语过多，请分段翻译。');
          error.code = 'GLOSSARY_LIMIT';
          throw error;
        }
        terms.push([marker, hit.target]);
        masked += marker;
        last = i = hit.end;
      }
      literal(chars.slice(last).join(''));
    }
    let offset = 0;
    for (const hit of text.matchAll(PROTECTED)) {
      scan(text.slice(offset, hit.index));
      literal(hit[0]);
      offset = hit.index + hit[0].length;
    }
    scan(text.slice(offset));
    return { text: masked, terms, direct: direct && terms.length ? restoreTerms(masked, terms) : null };
  };
}
