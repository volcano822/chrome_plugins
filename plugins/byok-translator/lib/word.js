/* 识别单词、生成候选词形并整理释义。后台负责查词。 */

const POS_MAP = {
  verb: 'v.',
  noun: 'n.',
  adjective: 'adj.',
  adverb: 'adv.',
  pronoun: 'pron.',
  preposition: 'prep.',
  conjunction: 'conj.',
  interjection: 'int.',
  determiner: 'det.',
  numeral: 'num.',
  article: 'art.',
  auxiliary: 'aux.'
};

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'at', 'for',
  'with', 'from', 'by', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'this', 'that', 'these', 'those', 'it', 'its', 'he', 'she', 'they', 'we',
  'you', 'i', 'his', 'her', 'their', 'our', 'your', 'my', 'me', 'him', 'them',
  'us', 'not', 'no', 'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would',
  'can', 'could', 'should', 'may', 'might', 'must', 'than', 'then', 'so', 'if',
  'when', 'where', 'which', 'who', 'what', 'how', 'why', 'there', 'here'
]);

/** 去掉首尾的非字母字符，再检查词形。 */
export function wordToken(text) {
  const value = String(text || '').trim();
  if (!value) return '';
  const cleaned = value.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
  if (cleaned.length < 2 || cleaned.length > 64) return '';
  if (!/^[\p{Script=Latin}][\p{Script=Latin}'’\-]*$/u.test(cleaned)) return '';
  return cleaned;
}

export function isWordToken(text) {
  return !!wordToken(text);
}

/** 先查原词，再尝试根据常见词尾推测的原形。 */
export function dictionaryCandidates(word) {
  const value = String(word || '').trim().toLowerCase();
  const out = [];
  const add = (candidate) => {
    if (!candidate || candidate.length < 2 || out.includes(candidate)) return;
    out.push(candidate);
  };
  add(value);

  if (value.endsWith('ies') && value.length > 4) add(value.slice(0, -3) + 'y');
  if (value.endsWith('ves') && value.length > 4) {
    add(value.slice(0, -3) + 'f');
    add(value.slice(0, -3) + 'fe');
  }
  if (value.endsWith('es') && value.length > 3) add(value.slice(0, -2));
  if (value.endsWith('s') && value.length > 2) add(value.slice(0, -1));

  if (value.endsWith('ied') && value.length > 4) add(value.slice(0, -3) + 'y');
  if (value.endsWith('ed') && value.length > 3) {
    add(value.slice(0, -2));
    add(value.slice(0, -1));
  }
  if (value.endsWith('ing') && value.length > 4) {
    const stem = value.slice(0, -3);
    add(stem);
    add(stem + 'e');
    if (/([b-df-hj-np-tv-z])\1$/.test(stem)) add(stem.slice(0, -1));
  }
  if (value.endsWith('er') && value.length > 4) {
    add(value.slice(0, -2));
    add(value.slice(0, -1));
  }

  return out;
}

export function normalizePos(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (POS_MAP[value]) return POS_MAP[value];
  const first = value.split(/[\s,;/]+/)[0];
  return POS_MAP[first] || (first ? first.slice(0, 6) + '.' : '');
}

function stemToken(token) {
  if (token.length > 4 && token.endsWith('ies')) return token.slice(0, -3) + 'y';
  if (token.length > 4 && /(s|x|z|ch|sh|o)es$/.test(token)) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  if (token.length > 4 && token.endsWith('ed')) return token.slice(0, -2);
  if (token.length > 5 && token.endsWith('ing')) return token.slice(0, -3);
  return token;
}

function tokenize(text) {
  const words = String(text || '')
    .toLowerCase()
    .match(/[a-z][a-z'’-]{1,}/g) || [];
  return words.map(stemToken);
}

function scoreDefinition(definition, context, word) {
  const wordLower = String(word || '').toLowerCase();
  const wordStem = stemToken(wordLower);
  const contextTokens = new Set(
    tokenize(context).filter((token) => token !== wordStem && !STOP_WORDS.has(token))
  );
  const haystack = tokenize(
    [definition.definition, definition.example, ...(definition.synonyms || [])].join(' ')
  );
  let score = 0;
  for (const token of haystack) {
    if (contextTokens.has(token)) score += 3;
  }
  if (definition.example) score += 1;
  if (definition.example && definition.example.toLowerCase().includes(wordLower)) score += 1;
  return score;
}

function pickPhonetic(entries) {
  for (const entry of entries || []) {
    if (typeof entry.phonetic === 'string' && entry.phonetic.trim()) {
      return cleanPhonetic(entry.phonetic);
    }
    for (const item of entry.phonetics || []) {
      if (item && typeof item.text === 'string' && item.text.trim()) {
        return cleanPhonetic(item.text);
      }
    }
  }
  return '';
}

function cleanPhonetic(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (/^\/.*\/$/.test(text)) return text;
  return '/' + text.replace(/^\/+|\/+$/g, '') + '/';
}

function collectDefinitions(entries) {
  const out = [];
  for (const entry of entries || []) {
    for (const meaning of entry.meanings || []) {
      const pos = normalizePos(meaning.partOfSpeech);
      for (const item of meaning.definitions || []) {
        const definition = String((item && item.definition) || '').trim();
        if (!definition) continue;
        out.push({
          pos,
          posRaw: String(meaning.partOfSpeech || ''),
          definition,
          example: String((item && item.example) || '').trim(),
          synonyms: Array.isArray(item && item.synonyms)
            ? item.synonyms.filter((word) => typeof word === 'string').slice(0, 8)
            : []
        });
      }
    }
  }
  return out;
}

/**
 * 按语境相关度排序，去重后最多返回三条释义。
 * @param {object[]} entries 原始词条
 * @param {object[]} phoneticEntries 用于补音标的原形词条
 * @param {string} word 用户选中的词
 * @param {string} context 选中词所在句子
 */
export function normalizeWordEntries(entries, phoneticEntries, word, context) {
  const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
  const all = collectDefinitions(list);
  if (!all.length) return null;

  const scored = all.map((item, index) => ({
    ...item,
    index,
    score: scoreDefinition(item, context, word)
  }));
  scored.sort((a, b) => b.score - a.score || a.index - b.index);

  const definitions = [];
  const seen = new Set();
  for (const item of scored) {
    const key = item.definition.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    definitions.push({
      pos: item.pos,
      meaning: item.definition,
      example: item.example
    });
    if (definitions.length >= 3) break;
  }

  const exampleDefinition = scored.find((item) => item.example);
  const contextText = String(context || '').trim();
  const example = contextText || (exampleDefinition ? exampleDefinition.example : '');

  return {
    word: String(word || '').trim(),
    lemma: String((list[0] && list[0].word) || '').trim(),
    phonetic: pickPhonetic(phoneticEntries && phoneticEntries.length ? phoneticEntries : list),
    definitions,
    example: example.slice(0, 320),
    context: contextText.slice(0, 320)
  };
}