/* HLS 解析与 AES-128 解密的自测脚本（Node 18+）：node hls-parse-test.mjs */
import fs from 'fs';
import vm from 'vm';
import nodeCrypto from 'crypto';

const file = new URL('../offscreen.js', import.meta.url).pathname;
const src = fs.readFileSync(file, 'utf8');
const namingSrc = fs.readFileSync(new URL('../naming.js', import.meta.url).pathname, 'utf8');

/* ---- 假网络 ---- */
const routes = new Map();
const fakeFetch = async (url) => {
  const u = String(url);
  if (!routes.has(u)) return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
  const body = routes.get(u);
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  return { ok: true, status: 200, async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); } };
};

const ctx = {
  chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({}) } },
  navigator: {},
  console, URL, Blob, TextDecoder, TextEncoder, setTimeout, clearTimeout,
  crypto: globalThis.crypto,
  fetch: fakeFetch,
  MediaRecorder: function () {},
  AudioContext: function () {}
};
ctx.MediaRecorder.isTypeSupported = () => false;
vm.createContext(ctx);
vm.runInContext(namingSrc + '\n' + src, ctx);
// 顶层 function 声明会挂到 global，直接取用
const { resolvePlaylist, parseMaster, decryptSegment, seqIv, hexToBytes } = ctx;

const results = [];
const check = (name, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`);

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

console.log(results.join('\n'));
const failed = results.some((result) => result.startsWith('FAIL'));
console.log(`\n${failed ? 'SOME FAILED' : 'ALL PASS'}`);
if (failed) process.exitCode = 1;
