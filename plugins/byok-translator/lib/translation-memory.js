/* 仅供后台网页翻译使用。调用方在校验当前轮次和站点授权后传入已编号的段落。 */
import { findResidualSecrets, maskText } from './privacy.js';

const DATABASE = 'byok.translationMemory';
const STORE = 'segments';
const FORMAT = 1;
const DAY = 86400000;
const PER_SITE = 500;
const TOTAL = 5000;

function validOrigin(origin) {
  return typeof origin === 'string' && /^https?:\/\//.test(origin) && URL.canParse(origin) &&
    new URL(origin).origin === origin;
}

function enabled(scope) {
  return scope?.incognito === false && validOrigin(scope.origin) &&
    Number.isInteger(scope.days) && scope.days >= 1 && scope.days <= 30 &&
    typeof scope.memoryRevision === 'string' && !!scope.memoryRevision &&
    typeof scope.sourceLang === 'string' && typeof scope.targetLang === 'string' && !!scope.targetLang &&
    typeof scope.provider === 'string' && !!scope.provider && typeof scope.baseUrl === 'string' &&
    typeof scope.model === 'string' && typeof scope.glossaryRevision === 'string' &&
    Array.isArray(scope.presets) && scope.presets.every(id => typeof id === 'string') &&
    typeof scope.masking === 'boolean';
}

async function hash(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

// 原始代码和地址应已在网页端编号。对引擎额外返回的模板、网址和明显代码也跳过记忆。
const RAW = /[{}\x60]|<\/?(?:code|pre|script)\b|[a-z][\w+.-]*:\/\/|www\.|(?<![\w.-])(?:[\w-]+\.)+[a-z]{2,}[:/?#]|\b[a-z_$][\w$]*\([^()\n]*\)/i;

function markers(text, expected) {
  if (typeof text !== 'string' || !text.trim() || RAW.test(text.normalize('NFKC')) ||
      maskText(text).count || findResidualSecrets(text).length) return -1;
  const seen = new Set();
  for (const [, number] of text.matchAll(/⟦([1-9]\d*)⟧|[⟦⟧]/g)) {
    if (!number || seen.has(number) ||
        (expected === undefined ? +number !== seen.size + 1 : +number > expected)) return -1;
    seen.add(number);
  }
  return seen.size;
}

function validTranslation(text, count, translation) {
  // 有些引擎会把整段原文附在译文前后，这类结果只在当前页面显示。
  return markers(translation, count) === count && !translation.includes(text.trim());
}

async function prepare(scope, texts, translations) {
  const {origin, days, memoryRevision, sourceLang, targetLang, provider, baseUrl, model,
    glossaryRevision, presets, masking} = scope;
  // 固定字段顺序，不接受其他设置（例如凭据或词表）进入索引。
  const config = [FORMAT, origin, days, memoryRevision, sourceLang, targetLang, provider, baseUrl,
    model, glossaryRevision, presets, masking];
  const entries = await Promise.all(texts.map(async (text,i) => {
    const count = markers(text);
    if (count < 0 || (translations && !validTranslation(text,count,translations[i]))) return null;
    return {i, count, key:await hash([config,text])};
  }));
  return entries.filter(Boolean);
}

function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      request.onsuccess = () => request.result?.close();
      reject(new Error('翻译记忆库被占用'));
    };
  });
}

// 所有散列运算均在事务外完成。事务内只等待 IndexedDB 请求，直到提交才报告成功。
async function access(work,signal) {
  signal?.throwIfAborted();
  const opening = indexedDB.open(DATABASE,1);
  opening.onupgradeneeded = () => {
    const store = opening.result.createObjectStore(STORE,{autoIncrement:true});
    store.createIndex('key','key',{unique:true});
    store.createIndex('site','site');
    store.createIndex('expiresAt','expiresAt');
  };
  const db = await result(opening);
  let cancel;
  try {
    signal?.throwIfAborted();
    const tx = db.transaction(STORE,'readwrite');
    cancel = () => {
      try { tx.abort(); } catch { /* 事务已提交或已中断。 */ }
    };
    signal?.addEventListener('abort',cancel,{once:true});
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    const operation = work(tx.objectStore(STORE)).catch(error => {
      cancel();
      throw error;
    });
    const [value] = await Promise.all([operation,done]);
    return value;
  } finally {
    if (cancel) signal?.removeEventListener('abort',cancel);
    db.close();
  }
}

async function removeKeys(store, request) {
  for (const key of await result(request)) store.delete(key);
}

function expire(store) {
  return removeKeys(store,store.index('expiresAt').getAllKeys(IDBKeyRange.upperBound(Date.now())));
}

// 自增主键按写入先后排序，站点索引的同值记录也按主键排序。同一毫秒写入仍能稳定淘汰最早项。
async function trim(store, index, key, limit) {
  const excess = await result(index.count(key)) - limit;
  if (excess > 0) await removeKeys(store,index.getAllKeys(key,excess));
}

export async function readMemory(scope, texts) {
  const misses = Array(texts.length).fill(null);
  try {
    if (!enabled(scope)) return misses;
    const entries = await prepare(scope,texts);
    if (!entries.length) return misses;
    return await access(async store => {
      await expire(store);
      const hits = [...misses];
      const index = store.index('key');
      await Promise.all(entries.map(async ({key,count,i}) => {
        const row = await result(index.get(key));
        if (row?.expiresAt > Date.now() && validTranslation(texts[i],count,row.translation)) {
          hits[i] = row.translation;
        }
      }));
      return hits;
    });
  } catch {
    return misses;
  }
}

export async function writeMemory(scope, texts, translations,signal) {
  try {
    if (!enabled(scope) || !Array.isArray(translations) || texts.length !== translations.length) return 0;
    const entries = await prepare(scope,texts,translations);
    if (!entries.length) return 0;
    const site = await hash(scope.origin);
    const values = new Map(entries.map(({key,i}) => [key,translations[i]]));
    return await access(async store => {
      await expire(store);
      const index = store.index('key');
      const old = await Promise.all([...values.keys()].map(key => result(index.getKey(key))));
      for (const id of old) if (id !== undefined) store.delete(id);
      const expiresAt = Date.now() + scope.days * DAY;
      for (const [key,translation] of values) store.add({key, site, translation, expiresAt});
      await trim(store,store.index('site'),site,PER_SITE);
      await trim(store,store,undefined,TOTAL);
      return Math.min(values.size,PER_SITE);
    },signal);
  } catch {
    return 0;
  }
}

export async function clearMemory(origin) {
  try {
    if (origin === undefined) {
      await result(indexedDB.deleteDatabase(DATABASE));
    } else {
      if (!validOrigin(origin)) return false;
      if (!(await indexedDB.databases()).some(db => db.name === DATABASE)) return true;
      const site = await hash(origin);
      await access(store => removeKeys(store,store.index('site').getAllKeys(site)));
    }
    return true;
  } catch {
    return false;
  }
}
