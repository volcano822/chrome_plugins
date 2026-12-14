import { DEBUG_LOG_KEY, appendDebugEntry, normalizeDebugLog, sanitizeDebugEntry } from './debug.js';

const INCOMPLETE_KEY = 'byok.debugIncomplete';

// 清空和重新开启都会更换标识。后台重启后，旧页面尚未完成的报文也不能回填。
export function createDebugSession(storage) {
  let id = '';
  let incomplete = false;
  let queue = Promise.resolve();

  function configure(enabled) {
    if (enabled !== !!id) id = enabled ? crypto.randomUUID() : '';
  }

  function enqueue(task) {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  }

  async function markIncomplete() {
    incomplete = true;
    await storage.set({ [INCOMPLETE_KEY]: true }).catch(() => {});
  }

  function write(entry, { session, mirror = true } = {}) {
    if (!id || (session !== undefined && session !== id)) return;
    if ((entry.request || entry.response) && !session) return;
    const current = id;
    const clean = sanitizeDebugEntry(entry);
    if (!clean) return;
    if (mirror) {
      const { request, response, ...summary } = clean;
      console.log('[BYOK翻译][debug]', summary);
    }
    void enqueue(async () => {
      if (id !== current) return;
      try {
        const saved = await storage.get(DEBUG_LOG_KEY);
        if (id !== current) return;
        await storage.set({
          [DEBUG_LOG_KEY]: appendDebugEntry(saved[DEBUG_LOG_KEY], clean, { now: clean.at })
        });
      } catch {
        // 会话存储失败时不把正文转存到磁盘或控制台。
        await markIncomplete();
      }
    });
  }

  function capture() {
    const session = id;
    return entry => write(entry, { session });
  }

  function read() {
    const current = id;
    return enqueue(async () => {
      if (!current || current !== id) return { entries: [], incomplete: false };
      const saved = await storage.get([DEBUG_LOG_KEY, INCOMPLETE_KEY]);
      const list = saved[DEBUG_LOG_KEY] || [];
      const entries = normalizeDebugLog(list);
      // 和追加共用队列，避免清理过期记录时覆盖刚写入的报文。
      if (entries.length !== list.length && current === id) {
        try {
          if (entries.length) await storage.set({ [DEBUG_LOG_KEY]: entries });
          else await storage.remove(DEBUG_LOG_KEY);
        } catch {
          await markIncomplete();
        }
      }
      return {
        entries: current === id ? entries : [],
        incomplete: incomplete || saved[INCOMPLETE_KEY] === true
      };
    });
  }

  function clear() {
    if (id) id = crypto.randomUUID();
    return enqueue(async () => {
      try {
        await storage.remove([DEBUG_LOG_KEY, INCOMPLETE_KEY]);
        incomplete = false;
        return true;
      } catch {
        await markIncomplete();
        return false;
      }
    });
  }

  return { get id() { return id; }, get enabled() { return !!id; }, configure, write, capture, read, clear };
}
