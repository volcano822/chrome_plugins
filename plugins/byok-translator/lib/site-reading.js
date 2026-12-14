import './region-selectors.js';
import { normalizeEnginePolicy } from './settings.js';

const { validSelector, parseCardRule } = globalThis.byokRegionSelectors;
const validRegion = value => validSelector(value) || !!parseCardRule(value);
const MAX_EXCLUDES = 10;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const POLICY_PREFIX = 'byok.sitePolicy.';

function keyFor(origin, prefix = 'byok.siteReading.') {
  // 调用方只能传入发件页的规范来源，绝不保存路径、查询参数或凭据。
  if (typeof origin !== 'string' || !/^https?:\/\//.test(origin) ||
      !URL.canParse(origin) || new URL(origin).origin !== origin) {
    throw new Error('页面来源无效，无法读取或保存本站设置。');
  }
  return prefix + origin;
}

function emptySite() {
  return { include: '', exclude: [], revision: '' };
}

async function load(key) {
  const saved = (await chrome.storage.local.get(key))[key];
  if (saved === undefined) return emptySite();
  const { include, exclude, revision } = saved || {};
  // 损坏的排除项不能静默丢弃，否则会无意扩大翻译范围。
  if ((include !== '' && !validRegion(include)) ||
      !Array.isArray(exclude) || exclude.length > MAX_EXCLUDES || !exclude.every(validRegion) ||
      (!include && !exclude.length) || typeof revision !== 'string' || !UUID.test(revision)) {
    throw new Error('本站区域规则无效，请重置后重新选取。');
  }
  return { include, exclude, revision };
}

// 区域与策略独立存储，重置区域不会解除本站限制。损坏的绑定必须重新选择。
function decodePolicy(saved) {
  const policy = saved === undefined ? { mode: 'inherit' }
    : normalizeEnginePolicy(saved?.policy) || { mode: 'bound' };
  const { days, memoryRevision } = saved || {};
  if (Number.isInteger(days) && days >= 1 && days <= 30 &&
      typeof memoryRevision === 'string' && UUID.test(memoryRevision)) {
    return { days, memoryRevision, policy };
  }
  return { days: 0, memoryRevision: '', policy };
}

async function loadPolicy(key) {
  return decodePolicy((await chrome.storage.local.get(key))[key]);
}

// 后台串行执行读、改、写，避免不同标签页的修改覆盖彼此。
let writes = Promise.resolve();

function enqueue(task) {
  const operation = writes.then(task);
  writes = operation.then(() => {}, () => {});
  return operation;
}

export async function readPolicy(origin) {
  await writes;
  return loadPolicy(keyFor(origin, POLICY_PREFIX));
}

export async function readSite(origin) {
  await writes;
  const [site, policy] = await Promise.all([
    load(keyFor(origin)), loadPolicy(keyFor(origin, POLICY_PREFIX))
  ]);
  return { ...site, ...policy };
}

function updatePolicy(origin, update) {
  return enqueue(async () => {
    const key = keyFor(origin, POLICY_PREFIX);
    const next = update(await loadPolicy(key));
    if (!next.days && next.policy.mode === 'inherit') await chrome.storage.local.remove(key);
    else await chrome.storage.local.set({ [key]: next });
    return next;
  });
}

export function setMemoryDays(origin, days) {
  return updatePolicy(origin, current => {
    if (!Number.isInteger(days) || days < 0 || days > 30) throw new Error('保留天数应为 0 到 30 的整数。');
    if (days === current.days) return current;
    return { ...current, days, memoryRevision: days ? crypto.randomUUID() : '' };
  });
}

export function setSiteEngine(origin, policy) {
  const choice = normalizeEnginePolicy(policy);
  return updatePolicy(origin, current => {
    if (!choice) throw new Error('本站引擎无效，请重新选择。');
    return { ...current, policy: choice };
  });
}

export function revokeAllMemory() {
  return enqueue(async () => {
    const area = chrome.storage.local;
    const keys = area.getKeys ? await area.getKeys() : Object.keys(await area.get(null));
    const saved = await area.get(keys.filter(key => key.startsWith(POLICY_PREFIX)));
    const keep = {};
    const remove = [];
    for (const [key, value] of Object.entries(saved)) {
      const { policy } = decodePolicy(value);
      if (policy.mode === 'inherit') remove.push(key);
      else keep[key] = { days: 0, memoryRevision: '', policy };
    }
    if (remove.length) await area.remove(remove);
    if (Object.keys(keep).length) await area.set(keep);
    return true;
  });
}

export function writeSite(origin, action, selector) {
  return enqueue(async () => {
    const key = keyFor(origin);
    if (action === 'reset') {
      await chrome.storage.local.remove(key);
      return emptySite();
    }
    if ((action !== 'include' && action !== 'exclude') || !validRegion(selector)) {
      throw new Error('无法保存此区域，请重新选取。');
    }
    const site = await load(key);
    if (action === 'include') {
      site.include = selector;
    } else if (!site.exclude.includes(selector)) {
      if (site.exclude.length >= MAX_EXCLUDES) throw new Error('每个站点最多可排除 10 个区域。');
      site.exclude.push(selector);
    }
    site.revision = crypto.randomUUID();
    await chrome.storage.local.set({ [key]: site });
    return site;
  });
}
