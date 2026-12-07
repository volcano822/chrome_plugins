#!/usr/bin/env node
/**
 * 合并管线自测：OPFS 暂存、顺序拼接、并发上限、临时文件清理、无 OPFS 时的回落。
 *
 * 用 Node 里的内存对象冒充 OPFS（FileSystemDirectoryHandle / FileSystemWritableFileStream），
 * 只验证 offscreen.js 自己的逻辑：分片是否按序落位、拼接结果字节是否一致、临时文件是否删干净。
 * 真机上的 OPFS 行为（Chrome 侧）另有实测记录，不在这里覆盖。
 */

import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../offscreen.js', import.meta.url).pathname, 'utf8');
const namingSrc = fs.readFileSync(new URL('../naming.js', import.meta.url).pathname, 'utf8');

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) { pass++; console.log('PASS  ' + name + (detail ? '  -> ' + detail : '')); }
  else { fail++; console.log('FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
};

/* ---------------- 内存版 OPFS ---------------- */

class FakeFileHandle {
  constructor(dir, name) {
    this.dir = dir;
    this.name = name;
  }
  async createWritable() {
    const entry = this.dir.files.get(this.name);
    entry.chunks = [];
    entry.size = 0;
    const append = (chunk) => {
      const u = chunk instanceof Uint8Array
        ? chunk
        : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const copy = new Uint8Array(u.length);
      copy.set(u);
      entry.chunks.push(copy);
      entry.size += copy.length;
    };
    // 真实的 FileSystemWritableFileStream 既是 WritableStream，又有 write()/close() 便捷方法
    const ws = new WritableStream({ write: append });
    ws.write = async (chunk) => append(chunk);
    return ws;
  }
  async getFile() {
    const entry = this.dir.files.get(this.name);
    if (!entry) throw new Error('NotFoundError: ' + this.name);
    const blob = new Blob(entry.chunks);
    return blob;
  }
}

class FakeDir {
  constructor(name = '') {
    this.name = name;
    this.files = new Map();
    this.dirs = new Map();
  }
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
}

/* ---------------- 环境 ---------------- */

function makeRoutes(segments, head) {
  const routes = new Map();
  const media = ['#EXTM3U', '#EXT-X-VERSION:7'];
  if (head) media.push('#EXT-X-MAP:URI="init.mp4"');
  for (const s of segments) {
    media.push('#EXTINF:6.0,', s.name);
    routes.set('https://cdn.test/v/' + s.name, Buffer.from(s.body));
  }
  if (head) routes.set('https://cdn.test/v/init.mp4', Buffer.from(head));
  routes.set('https://cdn.test/v/index.m3u8', Buffer.from(media.join('\n')));
  return routes;
}

async function run({ segments, head = null, concurrency, withOpfs = true, delay = 8 }) {
  const routes = makeRoutes(segments, head);
  const messages = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const fakeFetch = async (url) => {
    const key = String(url);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, delay));
    try {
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

  class StubURL extends URL {}
  StubURL.createObjectURL = () => 'blob:stub';
  StubURL.revokeObjectURL = () => {};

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
    AudioContext: function () {}
  };
  ctx.MediaRecorder.isTypeSupported = () => false;
  vm.createContext(ctx);
  vm.runInContext(namingSrc + '\n' + src, ctx);

  await ctx.mergeHls('https://cdn.test/v/index.m3u8', concurrency);

  const finished = messages.filter((m) => m.type === 'mergeFinished').pop();
  const merged = root.dirs.get('stream-catcher-merge');
  const expected = Buffer.concat([
    ...(head ? [Buffer.from(head)] : []),
    ...segments.map((s) => Buffer.from(s.body))
  ]);

  return { ctx, messages, finished, merged, expected, maxInFlight, root };
}

/* ---------------- 用例 ---------------- */

const SEGS = [
  { name: 'a.ts', body: 'AAAA-0001' },
  { name: 'b.ts', body: 'BBBB-0002' },
  { name: 'c.ts', body: 'CCCC-0003' },
  { name: 'd.ts', body: 'DDDD-0004' }
];

/* 1. 带 EXT-X-MAP：字节顺序 + 落盘 */
{
  const r = await run({ segments: SEGS, head: 'HEAD-init', concurrency: 4 });
  const names = r.merged ? [...r.merged.files.keys()] : [];
  const entry = r.merged && r.merged.files.get(names[0]);
  const actual = entry ? Buffer.concat(entry.chunks.map((c) => Buffer.from(c))) : Buffer.alloc(0);
  // 带 EXT-X-MAP 时容器是 mp4
  check('OPFS：输出文件名为 merged.mp4', names.length === 1 && names[0] === 'merged.mp4', names.join(','));
  check('OPFS：拼接字节与源一致（含初始化段）', actual.equals(r.expected), `${actual.length} vs ${r.expected.length}`);
  check('OPFS：mergeFinished 报告大小一致', r.finished && r.finished.size === r.expected.length, r.finished && String(r.finished.size));
  check('OPFS：分片临时文件已删除', names.length === 1, names.join(','));
}

/* 1.1 无 EXT-X-MAP：容器回落 ts */
{
  const r = await run({ segments: SEGS, head: null, concurrency: 4 });
  const names = r.merged ? [...r.merged.files.keys()] : [];
  check('OPFS：无初始化段时输出 merged.ts', names.length === 1 && names[0] === 'merged.ts', names.join(','));
}

/* 2. 并发上限生效 */
{
  const r = await run({ segments: SEGS, head: null, concurrency: 2 });
  check('并发：上限 2 时同时在飞不超过 2', r.maxInFlight <= 2, 'max=' + r.maxInFlight);
  check('并发：确实并行（max>1）', r.maxInFlight > 1, 'max=' + r.maxInFlight);
}

/* 3. 并发越界被夹紧（不超分片总数、不超上限、不小于 1） */
{
  const r = await run({ segments: SEGS, head: null, concurrency: 99 });
  check('并发：99 被夹到 8（本例受 4 个分片限制）', r.maxInFlight === Math.min(8, SEGS.length), 'max=' + r.maxInFlight);
  const bad = await run({ segments: SEGS, head: null, concurrency: 0 });
  check('并发：0 被夹到 1（无并行）', bad.maxInFlight === 1, 'max=' + bad.maxInFlight);
}

/* 4. 进度消息序列 */
{
  const r = await run({ segments: SEGS, head: 'HEAD', concurrency: 2 });
  const prog = r.messages.filter((m) => m.type === 'mergeProgress');
  check('进度：起始有「读取播放列表」', /读取播放列表/.test(prog[0] && prog[0].text || ''), prog[0] && prog[0].text);
  check('进度：最后一条 100%', prog[prog.length - 1].pct === 100, String(prog[prog.length - 1].pct));
  check('进度：分片计数含初始化段', /5\/5 分片/.test(prog.map((p) => p.text).join('|')), prog.map((p) => p.text).slice(-2).join(' / '));
}

/* 5. 结束后清理临时目录 */
{
  const r = await run({ segments: SEGS, head: null, concurrency: 2 });
  await r.ctx.cleanupMerge();
  check('清理：cleanupMerge 后临时目录被删除', !r.root.dirs.has('stream-catcher-merge'));
}

/* 6. 无 OPFS 时回落内存路径，结果仍正确 */
{
  const r = await run({ segments: SEGS, head: 'HEAD-init', concurrency: 3, withOpfs: false });
  check('回落：没有 OPFS 也能完成合并', !!r.finished, r.finished && String(r.finished.size));
  check('回落：大小正确', r.finished && r.finished.size === r.expected.length, r.finished && `${r.finished.size} vs ${r.expected.length}`);
  check('回落：给出内存提示', r.messages.some((m) => /内存/.test(m.text || '')), '');
}

console.log('');
if (fail === 0) {
  console.log(`ALL PASS (${pass})`);
} else {
  console.log(`${fail} 项失败 / ${pass} 项通过`);
  process.exitCode = 1;
}