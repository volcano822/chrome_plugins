#!/usr/bin/env node
/**
 * 合并重写时间戳自测。
 *
 * 背景（真机实测）：站点下发的 HLS 分片常常各自从 0 开始计时，按字节直接拼接后
 * 容器时间轴会塌缩成单片段的长度——47:32 的成片被 ffprobe 报成 16.48s，并出现
 * DTS 回退，播放器进度条乱跳。offscreen.js 现在在合并阶段逐片平移 PTS/DTS/PCR、
 * 连续化 CC，并跳过异源分片（贴片广告）。
 *
 * 这里用真实的 SPS 字节（取自一条实际问题文件：544p 主体 / 1920 广告段）构造最小 TS，
 * 验证：时间戳被接成一条单调时间轴、CC 连续、异源段被跳过、内存回落路径行为一致。
 */

import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../offscreen.js', import.meta.url).pathname, 'utf8');
const namingSrc = fs.readFileSync(new URL('../naming.js', import.meta.url).pathname, 'utf8');

let pass = 0;
let fail = 0;
let lastBlob = null;
const check = (name, ok, detail) => {
  if (ok) { pass++; console.log('PASS  ' + name + (detail ? '  -> ' + detail : '')); }
  else { fail++; console.log('FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 真实 SPS（30 字节），分别来自 1280×544 主体与 1920 宽广告段 */
const SPS_544 = '64001facd94050045b016a02020280000003008000001907 8c18cb00'.replace(/\s/g, '');
const SPS_1920 = '640028acd940780227e5c05a808080a0000003002000000781e30632c000';

const TS = 188;
const MOD = 2 ** 33;

function pts5(v) {
  const x = ((v % MOD) + MOD) % MOD;
  const b = Buffer.alloc(5);
  b[0] = 0x21 | ((Math.floor(x / 2 ** 30) & 0x07) << 1);
  b[1] = Math.floor(x / 2 ** 22) & 0xff;
  b[2] = ((Math.floor(x / 2 ** 15) & 0x7f) << 1) | 1;
  b[3] = Math.floor(x / 2 ** 7) & 0xff;
  b[4] = ((x & 0x7f) << 1) | 1;
  return b;
}

/** 造一个最小 TS 分片：frames 个视频包，PTS 从 start 起默认每帧 +3600（25fps） */
function makeSegment({ spsHex = SPS_544, frames = 5, start = 0, step = 3600, pid = 0x100 } = {}) {
  const out = Buffer.alloc(TS * frames);
  for (let i = 0; i < frames; i++) {
    const o = i * TS;
    out[o] = 0x47;
    out[o + 1] = 0x40 | ((pid >> 8) & 0x1f); // PUSI + PID 高位
    out[o + 2] = pid & 0xff;
    out[o + 3] = 0x10 | (i & 0x0f); // 仅负载，CC 故意从 0 起（模拟各片独立计数）
    const pes = [
      0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, // PES 起始码 + stream_id + 长度占位
      0x80, // '10' 标记位
      0x80, // 仅 PTS
      0x05, // 头部 5 字节
      ...pts5(start + i * step),
      0x00, 0x00, 0x01, 0x67, ...Buffer.from(spsHex, 'hex'),
      0x00, 0x00, 0x01, 0x68
    ];
    Buffer.from(pes).copy(out, o + 4);
    // 剩余字节填非 0x47，避免被误当成包头
    for (let k = o + 4 + pes.length; k < o + TS; k++) out[k] = 0xaa;
  }
  return out;
}

/* 读输出里的所有 PTS */
function readPtsList(buf) {
  const list = [];
  for (let o = 0; o + TS <= buf.length; o += TS) {
    if (buf[o] !== 0x47) continue;
    const afc = (buf[o + 3] >> 4) & 3;
    const pay = o + 4 + (afc & 2 ? 1 + buf[o + 4] : 0);
    if (pay + 13 > o + TS) continue;
    if (!(buf[pay] === 0 && buf[pay + 1] === 0 && buf[pay + 2] === 1)) continue;
    if ((buf[pay + 7] & 0x80) === 0) continue;
    const p = pay + 9;
    list.push(
      ((buf[p] & 0x0e) >> 1) * 2 ** 30 +
      buf[p + 1] * 2 ** 22 +
      ((buf[p + 2] >> 1) & 0x7f) * 2 ** 15 +
      buf[p + 3] * 2 ** 7 +
      ((buf[p + 4] >> 1) & 0x7f)
    );
  }
  return list;
}

function readCcList(buf, pid = 0x100) {
  const list = [];
  for (let o = 0; o + TS <= buf.length; o += TS) {
    if (buf[o] !== 0x47) continue;
    if (((buf[o + 1] & 0x1f) << 8 | buf[o + 2]) !== pid) continue;
    list.push(buf[o + 3] & 0x0f);
  }
  return list;
}

/* ---------------- 伪 OPFS ---------------- */

class FakeFH {
  constructor(dir, name) { this.dir = dir; this.name = name; }
  async createWritable() {
    const e = this.dir.files.get(this.name);
    e.chunks = [];
    const append = (chunk) => {
      const u = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const copy = new Uint8Array(u.length); copy.set(u); e.chunks.push(copy); e.size += copy.length;
    };
    const ws = new WritableStream({ write: append });
    ws.write = async (c) => append(c instanceof Blob ? new Uint8Array(await c.arrayBuffer()) : c);
    return ws;
  }
  async getFile() {
    const e = this.dir.files.get(this.name);
    if (!e) throw new Error('NotFoundError: ' + this.name);
    if (this.name.startsWith('p')) this.dir.partReads++;
    return new Blob(e.chunks);
  }
}
class FakeDir {
  constructor(name = '') { this.name = name; this.files = new Map(); this.dirs = new Map(); this.partReads = 0; }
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
    return new FakeFH(this, name);
  }
  async removeEntry(name, opts = {}) {
    if (this.dirs.delete(name) || this.files.delete(name)) return;
    if (opts.recursive) return;
    throw new Error('NotFoundError: ' + name);
  }
  *keys() { yield* [...this.dirs.keys(), ...this.files.keys()]; }
}

/* ---------------- 环境 ---------------- */

async function makeEnv({ playlists = [], withOpfs = true } = {}) {
  const routes = new Map();
  for (const p of playlists) for (const [k, v] of p.routes) routes.set(k, v);
  const messages = [];
  const fakeFetch = async (url) => {
    const key = String(url);
    if (!routes.has(key)) return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
    const buf = routes.get(key);
    return {
      ok: true, status: 200,
      async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); }
    };
  };
  class StubURL extends URL {}
  StubURL.createObjectURL = (b) => { lastBlob = b; return 'blob:stub'; };
  StubURL.revokeObjectURL = () => {};
  const root = new FakeDir('root');
  const ctx = {
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: async (m) => { messages.push(m); return {}; } } },
    navigator: withOpfs ? { storage: { getDirectory: async () => root } } : {},
    console, URL: StubURL, Blob, TextDecoder, TextEncoder, setTimeout, clearTimeout,
    crypto: globalThis.crypto, fetch: fakeFetch,
    MediaRecorder: function () {}, AudioContext: function () {}, AbortController
  };
  ctx.MediaRecorder.isTypeSupported = () => false;
  vm.createContext(ctx);
  vm.runInContext(namingSrc + '\n' + src, ctx);
  return { ctx, root, messages };
}

function makePlaylist(name, segs, { duration = 0.2, discontinuity = -1 } = {}) {
  const routes = new Map();
  const media = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6'];
  segs.forEach((bytes, i) => {
    if (discontinuity === i) media.push('#EXT-X-DISCONTINUITY');
    media.push(`#EXTINF:${duration},`, `${name}-${i}.ts`);
    routes.set(`https://cdn.test/${name}/${name}-${i}.ts`, bytes);
  });
  media.push('#EXT-X-ENDLIST');
  routes.set(`https://cdn.test/${name}/index.m3u8`, Buffer.from(media.join('\n')));
  return { routes, playlist: `https://cdn.test/${name}/index.m3u8` };
}

async function run(playlist, id, opts = {}) {
  const env = await makeEnv({ playlists: [playlist], withOpfs: opts.withOpfs });
  env.ctx.enqueueTasks([{ id, url: playlist.playlist, title: '测试片', concurrency: 2, skipOtherResolutions: opts.skipOtherResolutions }]);
  const t0 = Date.now();
  while (Date.now() - t0 < 5000) {
    if (env.messages.some((m) => m.type === 'task' && ['saving', 'failed', 'canceled'].includes(m.task.status))) break;
    await sleep(20);
  }
  const fin = env.messages.filter((m) => m.type === 'mergeFinished')[0] || null;
  const textMsg = env.messages.filter((m) => m.type === 'task').map((m) => m.task.text).pop() || '';
  return { env, fin, textMsg };
}

/* ---------------- 用例 ---------------- */

/* 1. 两片都从 0 起算（真实故障形态）：合并后必须是一条单调时间轴 */
{
  const a = makeSegment({ spsHex: SPS_544, frames: 5, start: 0 });
  const b = makeSegment({ spsHex: SPS_544, frames: 5, start: 0 });
  const p = makePlaylist('retime', [a, b]);
  const { env, fin } = await run(p, 'R1');
  const dir = env.root.dirs.get('stream-catcher-merge').dirs.get('R1');
  const merged = dir.files.get('merged.ts') ? Buffer.concat([...dir.files.get('merged.ts').chunks].map((c) => Buffer.from(c))) : null;
  check('重写：产出 merged.ts', !!merged);
  check('OPFS：每个分片仅读取一次', dir.partReads === 2, String(dir.partReads));
  const pts = merged ? readPtsList(merged) : [];
  check('重写：帧数未丢', pts.length === 10, String(pts.length));
  const mono = pts.every((v, i) => i === 0 || v > pts[i - 1]);
  check('重写：PTS 严格单调递增', mono, pts.join(','));
  check('重写：第二片接在第一片之后（间隔≈一帧）', pts.length === 10 && pts[5] - pts[4] === 3600, pts.length === 10 ? `gap=${pts[5] - pts[4]}` : 'n/a');
  const cc = merged ? readCcList(merged) : [];
  check('重写：CC 连续且按 16 回绕', cc.slice(1).every((v, i) => v === (cc[i] + 1) % 16), cc.join(','));
  check('重写：产出大小 = 两片之和', fin && fin.size === a.length + b.length, fin && String(fin.size));
  lastBlob = null;
}

/* 2. 异源分片（1920 广告段）按比例跳过 */
{
  const hero = () => makeSegment({ spsHex: SPS_544, frames: 5, start: 0 });
  const ad = makeSegment({ spsHex: SPS_1920, frames: 5, start: 0 });
  const p = makePlaylist('skip', [hero(), hero(), ad, hero(), hero(), hero()]);
  const full = await run(p, 'S0');
  check('默认保留所有分片，避免误删变更分辨率的正片', full.fin?.size === 6 * 5 * TS);
  const { env, fin, textMsg } = await run(p, 'S1', { skipOtherResolutions: true });
  const dir = env.root.dirs.get('stream-catcher-merge').dirs.get('S1');
  const merged = dir.files.get('merged.ts') ? Buffer.concat([...dir.files.get('merged.ts').chunks].map((c) => Buffer.from(c))) : null;
  check('异源：5 片正片被保留、1 片广告被跳过', fin && fin.size === 5 * 5 * TS, fin && `${fin.size}`);
  check('异源：输出里不再出现 1920 的 SPS', merged ? !merged.includes(Buffer.from(SPS_1920, 'hex')) : false);
  check('异源：任务文案说明跳过原因', /已跳过异源分片/.test(textMsg), textMsg.slice(0, 120));
  check('异源：跳过后时间轴仍连续', merged ? readPtsList(merged).length === 25 : false);
  lastBlob = null;
}

/* 3. 异源占比过高（>25%）时不敢跳，只重写时间戳，避免误删正片 */
{
  const mk = (sps) => makeSegment({ spsHex: sps, frames: 4, start: 0 });
  const p = makePlaylist('noskip', [mk(SPS_544), mk(SPS_1920), mk(SPS_544)]);
  const { fin } = await run(p, 'N1', { skipOtherResolutions: true });
  check('高占比异源：不跳过，全部保留', fin && fin.size === 3 * 4 * TS, fin && String(fin.size));
  lastBlob = null;
}

/* 4. 没有 OPFS 的内存回落路径同样重写时间戳 */
{
  const a = makeSegment({ spsHex: SPS_544, frames: 3, start: 0 });
  const b = makeSegment({ spsHex: SPS_544, frames: 3, start: 0 });
  const p = makePlaylist('mem', [a, b]);
  const { fin } = await run(p, 'M1', { withOpfs: false });
  const bytes = lastBlob ? readPtsList(Buffer.from(await lastBlob.arrayBuffer())) : [];
  check('内存回落：时间戳同样被重写', bytes.length === 6 && bytes[3] > bytes[2], bytes.join(','));
  check('内存回落：大小正确', fin && fin.size === a.length + b.length, fin && String(fin.size));
}

/* 5. 同分辨率的编码级别变化和不完整的 SPS 均不能触发删除 */
{
  const levelChange = makeSegment({ spsHex: SPS_544.replace('64001f', '640020') });
  const unknown = makeSegment({ spsHex: SPS_1920.slice(0, 8) });
  const p = makePlaylist('keep', [...Array.from({ length: 6 }, () => makeSegment()), levelChange, unknown]);
  const { env, fin } = await run(p, 'K1', { skipOtherResolutions: true });
  check('分辨率不变或未知：全部保留', fin?.size === 8 * 5 * TS, String(fin?.size));
  check('截断 SPS：不猜测宽高', !env.ctx.probeSegment(unknown).ok);
  check('裁剪：正确识别 1920×1080', env.ctx.probeSegment(makeSegment({ spsHex: SPS_1920 })).key === '1920x1080');
  // 首包只容纳 PES 头、NAL 起始码和 SPS 前四字节，其余 SPS 放在第二包。
  const split = Buffer.alloc(2 * TS);
  split.set([0x47, 0x41, 0, 0x30, 161]);
  levelChange.copy(split, 166, 4, 26);
  split.set([0x47, 1, 0, 0x11], TS);
  levelChange.copy(split, TS + 4, 26, TS);
  check('跨包 SPS：等下一包再判断', !env.ctx.probeSegment(split.subarray(0, TS)).ok &&
    env.ctx.probeSegment(split).key === '1280x544');
}

/* 6. 连续时间轴应保留原帧间隔，即使在片内遇到 33 位回绕，EXTINF 也不能覆盖原间隔。 */
for (const withOpfs of [true, false]) {
  const start = MOD - 3000;
  const a = makeSegment({ start, step: 1500 });
  const b = makeSegment({ start: start + 7500, step: 1500 });
  const p = makePlaylist('fps', [a, b]);
  lastBlob = null;
  await run(p, 'F1', { withOpfs });
  const pts = lastBlob ? readPtsList(Buffer.from(await lastBlob.arrayBuffer())) : [];
  check(`60fps 片内回绕、片间连续（${withOpfs ? 'OPFS' : '内存'}）`,
    pts.length === 10 && pts.every((v, i) => i === 0 || v - pts[i - 1] === 1500), pts.join(','));
}

/* 7. 时间戳重置、显式断点按清单时长接续。 */
{
  const p = makePlaylist('clock', [makeSegment(), makeSegment(), makeSegment({ start: 18000 })],
    { duration: 0.25, discontinuity: 2 });
  lastBlob = null;
  await run(p, 'D1');
  const pts = lastBlob ? readPtsList(Buffer.from(await lastBlob.arrayBuffer())) : [];
  check('EXTINF：重置和断点均按 0.25s 接续', pts.length === 15 &&
    pts[5] - pts[0] === 22500 && pts[10] - pts[5] === 22500, pts.join(','));
}

/* 8. PES 的时间戳必须在同一 TS 包内，且标记位、头长和适配字段都要合法。 */
{
  const { ctx } = await makeEnv();
  const split = Buffer.alloc(2 * TS);
  split.set([0x47, 0x41, 0, 0x30, 168]);
  const pts = pts5(0);
  pts[0] |= 0x10;
  split.set([0, 0, 1, 0xe0, 0, 0, 0x80, 0xc0, 10, ...pts, 0x11], 173);
  split.set([0x47, 0x41, 0, 0x11], TS);
  const saved = Buffer.from(split);
  ctx.retimeSegment(split, 90000, new Map());
  check('跨包 DTS：下一包包头未被改写', split.equals(saved));
  const malformed = makeSegment({ frames: 1 });
  malformed[15] &= 0xfe;
  check('PTS 标记位缺失：跳过', !ctx.pesHead(malformed, 0));
  malformed[15] |= 1;
  malformed[12] = 4;
  check('PES 头过短：跳过', !ctx.pesHead(malformed, 0));
  const badPcr = Buffer.alloc(TS);
  badPcr.set([0x47, 0x41, 0, 0x30, 1, 0x10]);
  const expected = Buffer.from(badPcr);
  ctx.retimeSegment(badPcr, 90000, new Map());
  check('适配字段过短：不改写负载', badPcr.equals(expected));

  // 含 B 帧时 PTS 可以晚于 DTS，间隔应原样保留。PCR 的扩展位也必须保留。
  const av = Buffer.alloc(TS);
  av.set([0x47, 0x41, 0, 0x30, 7, 0x10, 0, 0, 0, 0, 0x7e, 37]);
  const display = pts5(10800);
  display[0] |= 0x10;
  const decode = pts5(3600);
  decode[0] = 0x11;
  av.set([0, 0, 1, 0xe0, 0, 0, 0x80, 0xc0, 10, ...display, ...decode], 12);
  ctx.createTsRewriter()(av, 0);
  check('解码时钟：PTS/DTS/PCR 等量平移', ctx.readTs33(av, 21) === 97200 &&
    ctx.readTs33(av, 26) === 90000 && av.readUInt32BE(6) * 2 === 86400 && av[10] === 0x7e && av[11] === 37);
}

/* 9. OPFS 与内存合并均需处理拼接期间的取消。 */
for (const withOpfs of [true, false]) {
  const { ctx, root } = await makeEnv({ withOpfs });
  const parts = [makeSegment(), makeSegment()];
  const controller = new AbortController();
  const options = { signal: controller.signal };
  let ticks = 0;
  let error;
  const stop = () => { ticks++; controller.abort(); };
  try {
    if (withOpfs) {
      for (const [i, part] of parts.entries()) await ctx.writePart(root, i, part);
      await ctx.mergeParts(root, parts.length, 'ts', stop, options);
    } else {
      await ctx.mergePartsMemory(parts, 'ts', stop, options);
    }
  } catch (e) { error = e; }
  check(`拼接取消（${withOpfs ? 'OPFS' : '内存'}）：下一片不再处理`,
    error?.name === 'AbortError' && ticks === 1, error?.name);
}

console.log(fail ? `\nFAILED ${fail}` : '\nALL PASS');
process.exit(fail ? 1 : 0);
