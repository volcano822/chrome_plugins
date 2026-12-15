/* 真实消息路由 + 可重启的 MV3 worker，所有地址、下载和存储均为本地桩。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';

const src = ['naming.js', 'licensing-core.js', 'licensing.js', 'background.js']
  .map((file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8')).join('\n');
const playlist = 'https://cdn.example/one.m3u8';
const page = 'https://example.org/watch';
const worker = ({ expired = false, storage = {}, hasDocument = true } = {}) => {
  const sent = [];
  const listeners = {};
  const downloads = new Map();
  const event = (key) => ({ addListener: (fn) => { listeners[key] = fn; } });
  const chrome = {
    storage: {
      session: {
        async get() { return structuredClone(storage); },
        async set(data) { Object.assign(storage, structuredClone(data)); }
      },
      local: { async get() { return { installAt: Date.now() - (expired ? 9 : 0) * 86400000 }; } }
    },
    runtime: {
      getURL: (path) => 'chrome-extension://test/' + path,
      getContexts: async () => hasDocument ? [{}] : [],
      onMessage: event('message'),
      async sendMessage(msg) { sent.push(msg); return { ok: true }; }
    },
    offscreen: { async createDocument() { hasDocument = true; } },
    downloads: {
      onChanged: event('changed'), onDeterminingFilename: event('filename'),
      async download() { return 42; },
      async search({ id }) { return [downloads.get(id) || { id, state: 'in_progress' }]; }
    },
    tabs: { onRemoved: event('removed'), query: async () => [{ id: 1, title: '演示' }] },
    webRequest: { onBeforeRequest: event('request') }
  };
  const ctx = vm.createContext({
    chrome, importScripts() {}, URL, TextDecoder, TextEncoder, AbortController, AbortSignal, setTimeout, clearTimeout,
    fetch: async () => new Response('<title>示例</title><video src="' + playlist + '"></video>')
  });
  vm.runInContext(src, ctx);
  const send = (msg) => new Promise((resolve) => listeners.message(msg, {}, resolve));
  const offscreen = async (msg) => {
    listeners.message(msg, { url: chrome.runtime.getURL('offscreen.html') }, () => {});
    await flush();
  };
  const state = () => send({ type: 'getState', tabId: 1 });
  const finish = async (id) => offscreen({ type: 'mergeFinished', id, filename: 'one.ts', url: 'blob:test/1' });
  return { chrome, ctx, send, sent, storage, listeners, downloads, state, offscreen, finish };
};

test('试用结束后仍能解析、复制唯一候选，所有合并入口都要授权', async () => {
  const w = worker({ expired: true });
  for (const url of [page, playlist]) {
    const result = await w.send({ type: 'captureUrl', url });
    assert.equal(result.kind, 'candidates');
    assert.equal(result.candidates[0].url, playlist);
  }
  for (const req of [{ type: 'merge', url: playlist }, { type: 'mergeBatch', text: playlist }]) {
    assert.equal((await w.send(req)).code, 'LICENSE_REQUIRED');
  }
  assert.equal(w.sent.length, 0);
});

test('仅在下载完成后标为已保存，保存中清空、删除和取消都不影响数据', async () => {
  const w = worker();
  const { ids: [id] } = await w.send({ type: 'merge', url: playlist });
  await w.finish(id);
  assert.equal((await w.state()).tasks[0].status, 'saving');
  assert.equal((await w.state()).lastSaved, '');
  await w.send({ type: 'merge/cancel', id });
  await w.send({ type: 'merge/remove', id });
  assert.equal((await w.send({ type: 'merge/clear' })).removed, 0);
  assert.equal(w.sent.length, 1);
  w.listeners.changed({ id: 42, state: { current: 'complete' } });
  await flush();
  const state = await w.state();
  assert.equal(state.tasks[0].status, 'done');
  assert.equal(state.lastSaved, 'one.ts');
  assert.equal(w.sent.at(-1).type, 'cleanupMerge');
  await w.offscreen({ type: 'task', task: { id, status: 'saving' } });
  assert.equal((await w.state()).tasks[0].status, 'done');
});

test('worker 重启后收到中断事件，仍可释放临时目录并反馈失败', async () => {
  const w = worker();
  const { ids: [id] } = await w.send({ type: 'merge', url: playlist });
  await w.finish(id);
  const restart = worker({ storage: w.storage });
  restart.listeners.changed({ id: 42, state: { current: 'interrupted' }, error: { current: 'FILE_FAILED' } });
  await flush();
  const state = await restart.state();
  assert.equal(state.lastSaved, '');
  assert.equal(state.tasks[0].status, 'failed');
  assert.equal(restart.sent.filter((m) => m.type === 'cleanupMerge' && m.id === id).length, 1);
});

test('保留用户另存的文件名和分片筛选提示，不保留磁盘路径', async () => {
  const w = worker();
  const get = w.chrome.storage.local.get;
  w.chrome.storage.local.get = async () => ({ ...await get(), skipOtherResolutions: true, concurrency: 2 });
  const { ids: [id] } = await w.send({ type: 'merge', url: playlist });
  assert.equal(w.sent[0].tasks[0].skipOtherResolutions, true);
  assert.equal(w.sent[0].tasks[0].concurrency, 2);
  await w.offscreen({ type: 'mergeFinished', id, filename: 'one.ts', url: 'blob:fixture', note: ' · 已跳过异源分片' });
  w.listeners.changed({ id: 42, filename: { current: '/private/path/自定义.ts' } });
  w.listeners.changed({ id: 42, state: { current: 'complete' } });
  await flush();
  const state = await w.state();
  assert.equal(state.lastSaved, '自定义.ts');
  assert.match(state.tasks[0].text, /自定义.ts.*已跳过/);
  assert.ok(!JSON.stringify(w.storage).includes('/private/path/'));
});

test('极速下载即使错过 onChanged 也能回查结果，录制文件完成后释放 Blob', async () => {
  const w = worker();
  w.downloads.set(42, { id: 42, state: 'complete' });
  await w.offscreen({ type: 'finished', url: 'blob:test/2', size: 1024, filename: 'two.webm' });
  assert.equal((await w.state()).lastSaved, 'two.webm');
  assert.ok(w.sent.some((m) => m.type === 'cleanupRecording' && m.url === 'blob:test/2'));
});

test('直链保存中断不显示已保存，保留原始大小写', async () => {
  const w = worker();
  const r = await w.send({ type: 'captureUrl', url: 'https://cdn.example/My Film.mp4' });
  assert.match(r.filename, /^My Film /);
  w.listeners.changed({ id: 42, state: { current: 'interrupted' }, error: { current: 'USER_CANCELED' } });
  await flush();
  assert.equal((await w.state()).lastSaved, '');
});

test('并发入队去重且只创建一次离屏文档，通信失败允许重试', async () => {
  const w = worker({ hasDocument: false });
  let count = 0;
  w.chrome.offscreen.createDocument = async () => { count++; await flush(); };
  const req = { type: 'merge', url: playlist };
  const results = await Promise.all([w.send(req), w.send(req)]);
  assert.equal(count, 1);
  assert.equal(results.filter((r) => r.ok).length, 1);
  const send = w.chrome.runtime.sendMessage;
  w.chrome.runtime.sendMessage = async () => { throw new Error('连接已断开'); };
  const other = { type: 'merge', url: playlist + '?2' };
  assert.equal((await w.send(other)).ok, false);
  assert.equal((await w.state()).tasks.at(-1).status, 'failed');
  w.chrome.runtime.sendMessage = send;
  assert.equal((await w.send(other)).ok, true);
});

test('历史上限不会挤掉活跃任务，删除后迟到的进度不会让任务复活', async () => {
  const w = worker();
  const text = Array.from({ length: 31 }, (_, i) => playlist + '?' + i).join('\n');
  const r = await w.send({ type: 'mergeBatch', text });
  assert.equal((await w.state()).tasks.length, r.queued);
  const id = r.ids[0];
  await w.send({ type: 'merge/remove', id });
  await w.offscreen({ type: 'task', task: { id, status: 'canceled' } });
  assert.ok(!(await w.state()).tasks.some((t) => t.id === id));
});

test('播放列表可跨越 200 个后续分片保留，导航清空', async () => {
  const w = worker();
  const hit = (url) => w.listeners.request({ tabId: 1, type: 'media', url });
  hit(playlist);
  for (let i = 0; i < 205; i++) hit('https://cdn.example/' + i + '.ts');
  assert.equal((await w.state()).streams[0].url, playlist);
  w.listeners.request({ tabId: 1, type: 'main_frame', url: page });
  assert.equal((await w.state()).streams.length, 0);
});

test('重启时离屏文档已消失，旧任务明确失败且不阻塞重试', async () => {
  const w = worker();
  await w.send({ type: 'merge', url: playlist });
  const restart = worker({ storage: w.storage, hasDocument: false });
  assert.equal((await restart.state()).tasks[0].status, 'failed');
  assert.equal((await restart.send({ type: 'merge', url: playlist })).ok, true);
});

test('同一 worker 重建离屏文档时释放旧任务锁', async () => {
  const w = worker();
  await w.send({ type: 'merge', url: playlist });
  w.chrome.runtime.getContexts = async () => [];
  assert.equal((await w.send({ type: 'merge', url: playlist })).ok, true);
  assert.equal((await w.state()).tasks[0].status, 'failed');
});

test('播放页解析拒绝超大响应，视频内容改为直接下载', async () => {
  const w = worker();
  w.ctx.fetch = async () => new Response(new Uint8Array(8 * 1024 * 1024 + 1));
  assert.match((await w.send({ type: 'captureUrl', url: page })).error, /8 MB/);
  // 响应头就是音视频时不再当网页读，按类型补扩展名后交给下载器
  w.ctx.fetch = async () => new Response('', { headers: { 'Content-Type': 'video/mp4' } });
  assert.equal((await w.send({ type: 'captureUrl', url: page })).kind, 'download');
});

test('重启时下载记录已消失，任务可删除且释放临时文件', async () => {
  const w = worker();
  const { ids: [id] } = await w.send({ type: 'merge', url: playlist });
  await w.finish(id);
  const restart = worker({ storage: w.storage });
  restart.chrome.downloads.search = async () => [];
  await flush();
  assert.equal((await restart.state()).tasks[0].status, 'failed');
  assert.equal(restart.sent[0].type, 'cleanupMerge');
  assert.equal((await restart.send({ type: 'merge/clear' })).removed, 1);
});
