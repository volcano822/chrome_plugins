#!/usr/bin/env node
/**
 * 合并队列自测：OPFS 暂存、串行执行、取消、独立临时目录、文件名去重、无 OPFS 回落。
 *
 * 用 Node 里的内存对象冒充 OPFS，只验证 offscreen.js 自己的逻辑。真机行为（Chrome 侧
 * OPFS 与 chrome.downloads）另有端到端实测，不在这里覆盖。
 */

import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../offscreen.js', import.meta.url).pathname, 'utf8');
const namingSrc = fs.readFileSync(new URL('../naming.js', import.meta.url).pathname, 'utf8');

let pass = 0;
let lastBlob = null; // 最近一次 createObjectURL 收到的对象，用来核对下载时的 MIME
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) { pass++; console.log('PASS  ' + name + (detail ? '  -> ' + detail : '')); }
  else { fail++; console.log('FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 内存版 OPFS ---------------- */

class FakeFileHandle {
  constructor(dir, name) { this.dir = dir; this.name = name; }
  async createWritable() {
    const entry = this.dir.files.get(this.name);
    entry.chunks = [];
    entry.size = 0;
    const append = (chunk) => {
      const u = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const copy = new Uint8Array(u.length);
      copy.set(u);
      entry.chunks.push(copy);
      entry.size += copy.length;
    };
    const ws = new WritableStream({ write: append });
    ws.write = async (chunk) => append(chunk instanceof Blob ? new Uint8Array(await chunk.arrayBuffer()) : chunk);
    return ws;
  }
  async getFile() {
    const entry = this.dir.files.get(this.name);
    if (!entry) throw new Error('NotFoundError: ' + this.name);
    return new Blob(entry.chunks);
  }
}

class FakeDir {
  constructor(name = '') { this.name = name; this.files = new Map(); this.dirs = new Map(); }
  async getDirectoryHandle(name, opts = {}) {
    if (!this.dirs.has(name)) {
      if (!opts.create) throw new Error('NotFoundError: ' + name);
      this.dirs.set(name, new FakeDir(name));
    }
    return this.dirs.get(name);
  }
  async getFileHandle(name, opts = {}) {
    if (!this.files.has(name)) {
      if (!opts.create) throw new Error('NotFoundError: ' + name);
      this.files.set(name, { chunks: [], size: 0 });
    }
    return new FakeFileHandle(this, name);
  }
  async removeEntry(name, opts = {}) {
    if (this.dirs.delete(name)) return;
    if (this.files.delete(name)) return;
    if (opts.recursive) return;
    throw new Error('NotFoundError: ' + name);
  }
  *keys() { yield* [...this.dirs.keys(), ...this.files.keys()]; }
}

/* ---------------- 环境 ---------------- */

function makePlaylist(name, segCount, { head = null } = {}) {
  const routes = new Map();
  const segs = [];
  const media = ['#EXTM3U', '#EXT-X-VERSION:3'];
  if (head) media.push('#EXT-X-MAP:URI="init.mp4"');
  for (let i = 0; i < segCount; i++) {
    const body = `${name}-SEG-${i}`;
    segs.push({ name: `${name}-${i}.ts`, body });
    media.push('#EXTINF:6.0,', `${name}-${i}.ts`);
    routes.set(`https://cdn.test/${name}/${name}-${i}.ts`, Buffer.from(body));
  }
  media.push('#EXT-X-ENDLIST');
  routes.set(`https://cdn.test/${name}/index.m3u8`, Buffer.from(media.join('\n')));
  if (head) routes.set(`https://cdn.test/${name}/init.mp4`, Buffer.from(head));
  return { routes, segs, head, playlist: `https://cdn.test/${name}/index.m3u8` };
}

async function makeEnv({ withOpfs = true, delay = 6, playlists = [] } = {}) {
  const routes = new Map();
  const playlistHits = [];
  for (const p of playlists) for (const [k, v] of p.routes) routes.set(k, v);

  const messages = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const fakeFetch = async (url, opts = {}) => {
    const key = String(url);
    if (key.endsWith('.m3u8')) playlistHits.push({ url: key, at: Date.now() });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await sleep(delay);
      if (opts.signal && opts.signal.aborted) {
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      }
      if (!routes.has(key)) return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
      const buf = routes.get(key);
      return {
        ok: true,
        status: 200,
        async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); }
      };
    } finally {
      inFlight--;
    }
  };

  let seq = 0;
  const revoked = [];
  class StubURL extends URL {}
  StubURL.createObjectURL = (b) => { lastBlob = b; return 'blob:stub/' + ++seq; };
  StubURL.revokeObjectURL = (url) => { revoked.push(url); };

  const root = new FakeDir('root');
  const ctx = {
    chrome: {
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: async (m) => { messages.push(m); return {}; }
      }
    },
    navigator: withOpfs ? { storage: { getDirectory: async () => root } } : {},
    console,
    URL: StubURL,
    Blob,
    TextDecoder,
    TextEncoder,
    setTimeout,
    clearTimeout,
    crypto: globalThis.crypto,
    fetch: fakeFetch,
    MediaRecorder: function () {},
    AudioContext: function () {},
    AbortController
  };
  ctx.MediaRecorder.isTypeSupported = () => false;
  vm.createContext(ctx);
  vm.runInContext(namingSrc + '\n' + src, ctx);

  return { ctx, root, messages, playlistHits, revoked, stats: () => ({ maxInFlight }) };
}

/* 等队列跑空：任务进入 saving / failed / canceled 且数量达到预期 */
async function waitSettled(messages, expect, timeout = 8000) {
  const terminal = new Set(['saving', 'failed', 'canceled', 'done']);
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const done = new Map();
    for (const m of messages) {
      if (m.type === 'task' && terminal.has(m.task.status)) done.set(m.task.id, m.task.status);
    }
    if (done.size >= expect) return done;
    await sleep(20);
  }
  return null;
}

/* 同时处于 running 的任务数上限（验证串行） */
function maxConcurrentRunning(messages) {
  const live = new Set();
  let max = 0;
  for (const m of messages) {
    if (m.type !== 'task') continue;
    const { id, status } = m.task;
    if (status === 'running') {
      live.add(id);
      max = Math.max(max, live.size);
    } else if (status === 'saving' || status === 'failed' || status === 'canceled') {
      live.delete(id);
    }
  }
  return max;
}

function taskDir(root, id) {
  const base = root.dirs.get('stream-catcher-merge');
  return base && base.dirs.get(id);
}

function readFile(dir, name) {
  const entry = dir && dir.files.get(name);
  return entry ? Buffer.concat(entry.chunks.map((c) => Buffer.from(c))) : null;
}

/* ---------------- 用例 ---------------- */

/* 1. 单任务：EXT-X-MAP + 顺序拼接 + 独立目录 */
{
  const p = makePlaylist('one', 4, { head: 'HEAD-init' });
  const env = await makeEnv({ playlists: [p] });
  env.ctx.enqueueTasks([{ id: 'T1', url: p.playlist, title: '一号片', concurrency: 2 }]);
  await waitSettled(env.messages, 1);

  const dir = taskDir(env.root, 'T1');
  const names = dir ? [...dir.files.keys()] : [];
  const actual = readFile(dir, 'merged.mp4');
  const expected = Buffer.concat([Buffer.from('HEAD-init'), ...p.segs.map((s) => Buffer.from(s.body))]);
  check('单任务：输出 merged.mp4（带 EXT-X-MAP）', names.length === 1 && names[0] === 'merged.mp4', names.join(','));
  check('单任务：拼接字节与源一致', !!actual && actual.equals(expected), actual ? `${actual.length}/${expected.length}` : 'null');

  const fin = env.messages.filter((m) => m.type === 'mergeFinished')[0];
  check('单任务：mergeFinished 带任务 id 与大小', fin && fin.id === 'T1' && fin.size === expected.length, fin && `${fin.id} ${fin.size}`);
  check('单任务：状态走到 saving', env.messages.some((m) => m.type === 'task' && m.task.status === 'saving' && m.task.id === 'T1'));
  check('单任务：产物带 video/mp4 MIME（下载扩展名靠它）', !!lastBlob && lastBlob.type === 'video/mp4', lastBlob && lastBlob.type);
}

/* 1b. 纯 TS 分片：OPFS 取回的 File 没有 MIME，包一层后必须是 video/mp2t，否则下载会变成 .txt */
{
  const p = makePlaylist('tsu', 3);
  const env = await makeEnv({ playlists: [p] });
  env.ctx.enqueueTasks([{ id: 'TS1', url: p.playlist, title: '纯TS片', concurrency: 2 }]);
  await waitSettled(env.messages, 1);

  const fin = env.messages.filter((m) => m.type === 'mergeFinished')[0] || {};
  check('TS 产品：文件名以 .ts 结尾', /\.ts$/.test(fin.filename || ''), fin.filename);
  check('TS 产品：产物带 video/mp2t MIME', !!lastBlob && lastBlob.type === 'video/mp2t', lastBlob && lastBlob.type);
}

/* 2. 多任务串行 */
{
  const p1 = makePlaylist('a', 4);
  const p2 = makePlaylist('b', 4);
  const p3 = makePlaylist('c', 4);
  const env = await makeEnv({ playlists: [p1, p2, p3] });
  env.ctx.enqueueTasks([
    { id: 'A', url: p1.playlist, title: 'A片', concurrency: 2 },
    { id: 'B', url: p2.playlist, title: 'B片', concurrency: 2 },
    { id: 'C', url: p3.playlist, title: 'C片', concurrency: 2 }
  ]);
  const settled = await waitSettled(env.messages, 3);
  check('串行：三个任务都完成', !!settled && settled.size === 3, settled ? [...settled.keys()].join(',') : 'timeout');
  check('串行：同一时刻只有一个任务在跑', maxConcurrentRunning(env.messages) === 1, 'max=' + maxConcurrentRunning(env.messages));

  const order = env.playlistHits.map((h) => new URL(h.url).pathname.split('/')[1]).join('');
  check('串行：按入队顺序执行', order === 'abc', order);
  check('串行：三个任务各自有独立临时目录', ['A', 'B', 'C'].every((id) => !!taskDir(env.root, id)));
  check('串行：产物目录未互相覆盖', ['A', 'B', 'C'].every((id) => !!readFile(taskDir(env.root, id), 'merged.ts')));
}

/* 3. 取消排队中的任务：不发请求、状态 canceled */
{
  const p1 = makePlaylist('q1', 4);
  const p2 = makePlaylist('q2', 4);
  const env = await makeEnv({ playlists: [p1, p2] });
  env.ctx.enqueueTasks([
    { id: 'P1', url: p1.playlist, title: 'P1', concurrency: 2 },
    { id: 'P2', url: p2.playlist, title: 'P2', concurrency: 2 }
  ]);
  env.ctx.cancelTask('P2');
  const settled = await waitSettled(env.messages, 2);
  const p2State = [...env.messages].reverse().find((m) => m.type === 'task' && m.task.id === 'P2');
  check('取消排队：状态是 canceled', !!p2State && p2State.task.status === 'canceled', p2State && p2State.task.status);
  check('取消排队：被取消的任务没发过播放列表请求', !env.playlistHits.some((h) => /\/q2\//.test(h.url)), env.playlistHits.map((h) => h.url).join(','));
  check('取消排队：第一个任务照常完成', !!settled && settled.get('P1') === 'saving', settled && settled.get('P1'));
}

/* 4. 取消正在跑的任务：中断、清理目录、后续任务继续 */
{
  const p1 = makePlaylist('r1', 30);
  const p2 = makePlaylist('r2', 4);
  const env = await makeEnv({ playlists: [p1, p2], delay: 30 });
  env.ctx.enqueueTasks([
    { id: 'R1', url: p1.playlist, title: 'R1', concurrency: 2 },
    { id: 'R2', url: p2.playlist, title: 'R2', concurrency: 2 }
  ]);
  // 等它真正开始
  for (let i = 0; i < 200 && !env.messages.some((m) => m.type === 'task' && m.task.id === 'R1' && m.task.status === 'running'); i++) await sleep(10);
  env.ctx.cancelTask('R1');
  const settled = await waitSettled(env.messages, 2);
  const r1 = [...env.messages].reverse().find((m) => m.type === 'task' && m.task.id === 'R1');
  check('取消运行中：状态是 canceled', !!r1 && r1.task.status === 'canceled', r1 && r1.task.status);
  check('取消运行中：没有产出 mergeFinished', !env.messages.some((m) => m.type === 'mergeFinished' && m.id === 'R1'));
  check('取消运行中：临时目录被清掉', !taskDir(env.root, 'R1'));
  check('取消运行中：队列继续跑下一个', !!settled && settled.get('R2') === 'saving', settled && settled.get('R2'));
}

/* 5. 同名任务文件名不撞车 */
{
  const p1 = makePlaylist('n1', 2);
  const p2 = makePlaylist('n2', 2);
  const env = await makeEnv({ playlists: [p1, p2] });
  env.ctx.enqueueTasks([
    { id: 'N1', url: p1.playlist, title: '同样的名字', concurrency: 2 },
    { id: 'N2', url: p2.playlist, title: '同样的名字', concurrency: 2 }
  ]);
  await waitSettled(env.messages, 2);
  const names = env.messages.filter((m) => m.type === 'mergeFinished').map((m) => m.filename);
  check('同名任务：生成两个不同文件名', names.length === 2 && names[0] !== names[1], names.join(' | '));
  check('同名任务：第二个带 -2', /-2\.ts$/.test(names[1] || ''), names[1]);
}

/* 6. 无 OPFS 时回落内存 */
{
  const p = makePlaylist('m1', 3, { head: 'H' });
  const env = await makeEnv({ playlists: [p], withOpfs: false });
  env.ctx.enqueueTasks([{ id: 'M1', url: p.playlist, title: '内存片', concurrency: 2 }]);
  await waitSettled(env.messages, 1);
  const fin = env.messages.filter((m) => m.type === 'mergeFinished')[0];
  const expected = Buffer.concat([Buffer.from('H'), ...p.segs.map((s) => Buffer.from(s.body))]);
  check('无 OPFS：仍能完成并报告大小', !!fin && fin.size === expected.length, fin && String(fin.size));
  check('无 OPFS：给出内存提示', env.messages.some((m) => /内存/.test(m.task && m.task.text || '')));
}

/* 7. cleanupMerge 只删指定任务 */
{
  const p1 = makePlaylist('c1', 2);
  const p2 = makePlaylist('c2', 2);
  const env = await makeEnv({ playlists: [p1, p2] });
  env.ctx.enqueueTasks([
    { id: 'K1', url: p1.playlist, title: 'K1', concurrency: 2 },
    { id: 'K2', url: p2.playlist, title: 'K2', concurrency: 2 }
  ]);
  await waitSettled(env.messages, 2);
  await env.ctx.cleanupMerge('K1');
  check('清理：只删掉指定任务的目录', !taskDir(env.root, 'K1') && !!taskDir(env.root, 'K2'));
}

/* 8. 超过五个任务等待保存，不应提前释放未完成下载的 Blob */
{
  const playlists = Array.from({ length: 7 }, (_, i) => makePlaylist('wait' + i, 1));
  const env = await makeEnv({ playlists });
  env.ctx.enqueueTasks(playlists.map((p, i) => ({ id: 'W' + i, url: p.playlist })));
  await waitSettled(env.messages, 7);
  check('等待保存：七个 Blob 均仍可用', env.revoked.length === 0 &&
    env.messages.filter((m) => m.type === 'mergeFinished').length === 7);
  await env.ctx.cleanupMerge('W0');
  await env.ctx.cleanupMerge('W0');
  check('等待保存：只释放指定任务一次', env.revoked.join() === 'blob:stub/1');
}

/* 9. 失败必须先停止整组请求，后续任务才能开始。 */
{
  const bad = makePlaylist('bad', 30);
  bad.routes.delete('https://cdn.test/bad/bad-0.ts');
  const good = makePlaylist('good', 6);
  const env = await makeEnv({ playlists: [bad, good] });
  env.ctx.enqueueTasks([bad, good].map((p, i) => ({ id: 'retry' + i, url: p.playlist, concurrency: 2 })));
  const settled = await waitSettled(env.messages, 2);
  check('分片失败：原错误保留，后续任务继续', settled?.get('retry0') === 'failed' &&
    settled.get('retry1') === 'saving' && env.messages.some((m) => /404/.test(m.task?.error)));
  check('分片失败：没有越过并发上限，失败任务已清理', env.stats().maxInFlight <= 2 && !taskDir(env.root, 'retry0'));
}

console.log('');
if (fail === 0) {
  console.log(`ALL PASS (${pass})`);
} else {
  console.log(`${fail} 项失败 / ${pass} 项通过`);
  process.exitCode = 1;
}
