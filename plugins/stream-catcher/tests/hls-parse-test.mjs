/* HLS 解析与 AES-128 解密的自测脚本（Node 18+）：node hls-parse-test.mjs */
import fs from 'fs';
import vm from 'vm';
import nodeCrypto from 'crypto';

const file = new URL('../offscreen.js', import.meta.url).pathname;
const src = fs.readFileSync(file, 'utf8');
const namingSrc = fs.readFileSync(new URL('../naming.js', import.meta.url).pathname, 'utf8');

/* ---- 假网络 ---- */
const routes = new Map();
const redirects = new Map();
const hits = new Map();
const fakeFetch = async (url, options) => {
  const u = String(url);
  hits.set(u, (hits.get(u) || 0) + 1);
  if (!routes.has(u)) return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
  const body = routes.get(u);
  if (typeof body === 'function') return body(options);
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  return { ok: true, status: 200, url: redirects.get(u) || u, async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); } };
};

let output;
class FakeURL extends URL {
  static createObjectURL(file) { output = file; return 'blob:mock'; }
  static revokeObjectURL() {}
}
const ctx = {
  chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({}) } },
  navigator: {},
  console, URL: FakeURL, Blob, TextDecoder, TextEncoder, setTimeout, clearTimeout,
  AbortController,
  crypto: nodeCrypto.webcrypto,
  fetch: fakeFetch,
  MediaRecorder: function () {},
  AudioContext: function () {}
};
ctx.MediaRecorder.isTypeSupported = () => false;
vm.createContext(ctx);
vm.runInContext(namingSrc + '\n' + src, ctx);
// 顶层 function 声明会挂到 global，直接取用
const { resolvePlaylist, parseMaster, decryptSegment, seqIv, fetchBytes, pool } = ctx;

const results = [];
const check = (name, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`);
const errorOf = (promise) => promise.then(() => '', (e) => e.message);

/* ---- 用例1：master 选最高码率 + 媒体列表解析 ---- */
routes.set('https://cdn.example.com/master.m3u8', `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
high/index.m3u8
`);
routes.set('https://cdn.example.com/high/index.m3u8', `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:5
#EXT-X-MAP:URI="init.mp4"
#EXTINF:6.0,
seg1.m4s
#EXTINF:6.0,
seg2.m4s
#EXTINF:4.0,
https://other.cdn/seg3.ts
#EXT-X-ENDLIST
`);
const p1 = await resolvePlaylist('https://cdn.example.com/master.m3u8');
check('master 选最高码率分支', p1.segments.length === 3 && p1.segments[0].url === 'https://cdn.example.com/high/seg1.m4s', p1.segments.map(s => s.url).join(','));
check('EXT-X-MAP 初始化段识别为 mp4 容器', p1.mapUri === 'https://cdn.example.com/high/init.mp4' && p1.container === 'mp4', String(p1.mapUri));
check('MEDIA-SEQUENCE 递增（5,6,7）', p1.segments.map(s => s.seq).join(',') === '5,6,7', p1.segments.map(s => s.seq).join(','));
check('绝对地址分片保持原样', p1.segments[2].url === 'https://other.cdn/seg3.ts', p1.segments[2].url);

/* ---- 用例2：AES-128 解密（IV 显式给 + 默认按序号） ---- */
const key = nodeCrypto.randomBytes(16);
const ivHex = '0x' + '00112233445566778899aabbccddeeff';
const ivBuf = Buffer.from(ivHex.slice(2), 'hex');
const plain = Buffer.from('HELLO-SEGMENT-DATA-0123456789');
const cipher = nodeCrypto.createCipheriv('aes-128-cbc', key, ivBuf);
const enc = Buffer.concat([cipher.update(plain), cipher.final()]);

routes.set('https://cdn.example.com/key.bin', key);
const segA = { url: 'x', seq: 5, key: { method: 'AES-128', uri: 'https://cdn.example.com/key.bin', iv: ivHex } };
const outA = await decryptSegment(new Uint8Array(enc), segA);
check('AES-128 + 显式 IV 解密', Buffer.from(outA).equals(plain), Buffer.from(outA).toString());

const ivAuto = seqIv(5);
const cipher2 = nodeCrypto.createCipheriv('aes-128-cbc', key, ivAuto);
const enc2 = Buffer.concat([cipher2.update(plain), cipher2.final()]);
const outB = await decryptSegment(new Uint8Array(enc2), { url: 'x', seq: 5, key: { method: 'AES-128', uri: 'https://cdn.example.com/key.bin', iv: null } });
check('AES-128 + 默认序号 IV 解密', Buffer.from(outB).equals(plain));
check('seqIv 是 16 字节大端', ivAuto.length === 16 && ivAuto[15] === 5);

/* ---- 用例3：BYTERANGE 明确拒绝 ---- */
routes.set('https://cdn.example.com/br.m3u8', `#EXTM3U
#EXT-X-MAP:URI="init.mp4"
#EXT-X-BYTERANGE:1000@0
#EXTINF:6,
all.mp4
#EXT-X-ENDLIST
`);
let brErr = '';
try { await resolvePlaylist('https://cdn.example.com/br.m3u8'); } catch (e) { brErr = e.message; }
check('BYTERANGE 播放列表报清晰错误', /BYTERANGE/.test(brErr), brErr);

/* ---- 用例4：纯 TS 无 MAP -> ts 容器 ---- */
routes.set('https://cdn.example.com/plain.m3u8', `#EXTM3U
#EXTINF:5,
a.ts
#EXTINF:5,
b.ts
#EXT-X-ENDLIST
`);
const p4 = await resolvePlaylist('https://cdn.example.com/plain.m3u8');
check('纯 TS 流容器判定', p4.container === 'ts' && p4.mapUri === null && p4.segments.length === 2);

/* ---- 用例5：只有 master 的嵌套 ---- */
routes.set('https://cdn.example.com/nest.m3u8', `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1
inner.m3u8
`);
routes.set('https://cdn.example.com/inner.m3u8', `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1
inner2.m3u8
`);
let nestErr = '';
try { await resolvePlaylist('https://cdn.example.com/nest.m3u8'); } catch (e) { nestErr = e.message; }
check('嵌套 master 报错而非死循环', /嵌套/.test(nestErr), nestErr);

/* ---- 重定向与带引号的属性 ---- */
const origin = 'https://origin.example/entry.m3u8';
const variant = 'https://cdn.example/a/high.m3u8';
const target = 'https://media.example/b/';
const master = `#EXTM3U
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=10,BANDWIDTH=40,RESOLUTION=1280x720
high.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=20,RESOLUTION=640x360
low.m3u8`;
check('主列表不误用 AVERAGE-BANDWIDTH', parseMaster(master, origin)[0].bw === 40);
routes.set(origin, master);
redirects.set(origin, 'https://cdn.example/a/master.m3u8');
redirects.set(variant, target + 'video.m3u8');
const keyUri = target + 'key.bin?q=1,IV=2';
routes.set(keyUri, key);
routes.set(variant, `#EXTM3U
#EXT-X-DISCONTINUITY-SEQUENCE:8
#EXT-X-KEY:METHOD=AES-128,URI="key.bin?q=1,IV=2",IV=${ivHex}
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=NONE
#EXTINF:5,
seg.m4s
#EXT-X-ENDLIST`);
try {
  const p = await resolvePlaylist(origin);
  check('主列表和媒体列表都按重定向后的地址解析相对路径',
    p.mapUri === target + 'init.mp4' && p.segments[0].url === target + 'seg.m4s');
  check('初始化段保存声明时的密钥，URI 内的 IV= 不干扰解析',
    p.mapKey?.uri === keyUri && p.mapKey.iv === ivHex && p.segments[0].key === null);
  check('DISCONTINUITY-SEQUENCE 不触发分片不连续标记', !p.segments[0].disc);
  routes.set(target + 'init.mp4', enc);
  routes.set(target + 'seg.m4s', 'video data');
  const abort = new AbortController();
  await ctx.runTask({ id: 'encrypted-init', title: 'test', url: origin, abort, signal: abort.signal });
  check('合并任务将初始化段解密后与明文分片拼接',
    Buffer.from(await output.arrayBuffer()).equals(Buffer.concat([plain, Buffer.from('video data')])));
} catch (e) { check('重定向与加密初始化段', false, e.message); }

/* ---- 不输出明显不完整或损坏的文件 ---- */
const testUrl = 'https://cdn.example/check.m3u8';
for (const [name, body, expected] of [
  ['直播窗口', '#EXTINF:5,\na.ts', /直播|ENDLIST/],
  ['缺失分片 URI', '#EXTINF:5,\na.ts\n#EXTINF:6,\n#EXT-X-ENDLIST', /缺少|缺失/],
  ['缺少 EXTINF', 'a.ts\n#EXT-X-ENDLIST', /EXTINF/],
  ['不支持的分片协议', '#EXTINF:5,\nfile:///movie.ts\n#EXT-X-ENDLIST', /HTTP/i],
  ['初始化段字节范围', '#EXT-X-MAP:URI="i",BYTERANGE="8@0"', /BYTERANGE/],
  ['中途变更初始化段', '#EXT-X-MAP:URI="a"\n#EXTINF:5,\nx\n#EXT-X-MAP:URI="b"', /初始化段/],
  ['初始化段缺少 IV', '#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXT-X-MAP:URI="i"', /IV/],
  ['损坏 IV', '#EXT-X-KEY:METHOD=AES-128,URI="k",IV=0xGG', /IV/],
  ['缺少 METHOD', '#EXT-X-KEY:URI="k"', /METHOD/],
  ['不支持的加密方式', '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"', /SAMPLE-AES/]
]) {
  routes.set(testUrl, '#EXTM3U\n' + body);
  const err = await errorOf(resolvePlaylist(testUrl));
  check(name + '明确报错', expected.test(err), err);
}

/* ---- 任务内只请求一次密钥，下个任务同名密钥允许更新 ---- */
const sharedKey = 'https://cdn.example/shared.key';
routes.set(testUrl, `#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="shared.key",IV=0x5
#EXTINF:1,
a
#EXT-X-KEY:METHOD=AES-128,URI="shared.key",IV=0x6
#EXTINF:1,
b
#EXT-X-ENDLIST`);
for (const nextKey of [key, nodeCrypto.randomBytes(16)]) {
  routes.set(sharedKey, nextKey);
  const { signal } = new AbortController();
  const playlist = await resolvePlaylist(testUrl, signal);
  const decoded = await Promise.all(playlist.segments.map((s, i) => {
    const c = nodeCrypto.createCipheriv('aes-128-cbc', nextKey, seqIv(i + 5));
    return decryptSegment(Buffer.concat([c.update(plain), c.final()]), s, signal);
  })).catch(() => []);
  check('AES-128 短 IV 按 128 位补零，跨任务可轮换密钥', decoded.length === 2 && decoded.every(b => Buffer.from(b).equals(plain)));
}
check('并发分片复用单次密钥请求', hits.get(sharedKey) === 2);
routes.set(testUrl, '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:18446744073709551614\n#EXTINF:1,\na\n#EXTINF:1,\nb\n#EXT-X-ENDLIST');
const large = await resolvePlaylist(testUrl);
check('64 位序号生成的隐式 IV 保留低位',
  Buffer.from(seqIv(large.segments[0].seq)).toString('hex') === '0000000000000000fffffffffffffffe'
  && Buffer.from(seqIv(large.segments[1].seq)).toString('hex') === '0000000000000000ffffffffffffffff');

/* ---- 失败、超时与取消 ---- */
const missing = 'https://cdn.example/bad.ts?token=private';
const err = await errorOf(fetchBytes(missing));
check('404 不重试，错误不含签名参数', hits.get(missing) === 1 && /404/.test(err) && !err.includes('private'));
routes.set(missing, Buffer.alloc(0));
check('空响应不能被当作完整分片', /空/.test(await errorOf(fetchBytes(missing, undefined, 1))));
routes.set(missing, () => ({ ok: true, status: 206 }));
check('意外返回部分数据时停止', /206/.test(await errorOf(fetchBytes(missing, undefined, 1))));
routes.set(missing, '<!DOCTYPE html><title>登录</title>');
check('状态 200 的 HTML 不会混入分片', /网页/.test(await errorOf(fetchBytes(missing))));
const realTimer = ctx.setTimeout;
ctx.setTimeout = (fn) => realTimer(fn, 1);
routes.set(missing, () => {
  routes.set(missing, 'ok');
  return { ok: false, status: 503 };
});
check('临时网络错误可以重试', Buffer.from(await fetchBytes(missing)).toString() === 'ok');
routes.set(missing, ({ signal }) => ({
  ok: true, status: 200,
  arrayBuffer: () => new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason));
  })
}));
check('响应体卡死也能超时结束', /超时/.test(await errorOf(fetchBytes(missing, undefined, 1))));
const ctrl = new AbortController();
const pending = fetchBytes(missing, ctrl.signal);
ctrl.abort();
check('主动取消保留 AbortError', await pending.catch(e => e.name) === 'AbortError');
ctx.setTimeout = realTimer;

const abort = new AbortController();
const started = [];
let settled = false;
const failure = await errorOf(pool([0, 1, 2], async i => {
  started.push(i);
  if (!i) throw new Error('first');
  await new Promise(resolve => setTimeout(resolve, 5));
  settled = true;
}, 2, abort));
check('首个失败中断同组下载，等待收尾且不再派发新分片',
  failure === 'first' && abort.signal.aborted && settled && started.join() === '0,1');

console.log(results.join('\n'));
const failed = results.some((result) => result.startsWith('FAIL'));
console.log(`\n${failed ? 'SOME FAILED' : 'ALL PASS'}`);
if (failed) process.exitCode = 1;
