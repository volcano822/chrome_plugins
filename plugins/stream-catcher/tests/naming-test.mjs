/* 文件名生成的自测（Node 18+）：node naming-test.mjs */
import fs from 'fs';
import vm from 'vm';

const dir = new URL('../', import.meta.url).pathname;
const ctx = { URL, console, Date };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(dir + 'naming.js', 'utf8'), ctx);
const { cleanTitle, titleFromUrl, titleFromHtml, buildFilename, buildDownloadName } = ctx;

const results = [];
const eq = (name, got, want) => results.push(`${got === want ? 'PASS' : 'FAIL'}  ${name}\n        得到：${got}${got === want ? '' : `\n        期望：${want}`}`);

/* 真实站点标题 */
eq('影视站标题去噪', cleanTitle('罪恶拼图 第08集完整版免费在线观看-爱美剧'), '罪恶拼图 第08集');
eq('B 站标题', cleanTitle('【4K】某某视频_哔哩哔哩_bilibili'), '【4K】某某视频');
eq('YouTube 标题', cleanTitle('Some Video Title - YouTube'), 'Some Video Title');
eq('竖线分隔', cleanTitle('Product Demo | Acme'), 'Product Demo');
eq('保留集数不被当站点名删掉', cleanTitle('漫长的季节 第03集 - 腾讯视频'), '漫长的季节 第03集');
eq('非法字符清理', cleanTitle('a/b:c*d?e"f<g>h'), 'a b c d e f g h');
eq('HTML 实体', cleanTitle('Tom &amp; Jerry'), 'Tom & Jerry');
eq('全是噪声', cleanTitle('完整版 免费在线观看'), '');
eq('空标题', cleanTitle(''), '');

/* 地址推断 */
eq('index.m3u8 跳过码率/日期目录', titleFromUrl('https://cdn.example.com/20261118/16465_72c06683/2000k/index.m3u8'), '16465_72c06683');
eq('普通文件地址', titleFromUrl('https://cdn.a.com/movies/Interstellar.2014.mp4'), 'Interstellar.2014');
eq('下划线文件名不被拆开', titleFromUrl('https://cdn.a.com/v/my_video_final.mp4'), 'my_video_final');
eq('无有效路径回落域名', titleFromUrl('https://www.example.com/a/index.m3u8'), 'example.com');

/* 页面 title */
eq('从 HTML 取标题', titleFromHtml('<html><head><title>罪恶拼图 第08集完整版免费在线观看-爱美剧</title></head>'), '罪恶拼图 第08集');
eq('无 title 标签', titleFromHtml('<html></html>'), '');

/* 成品文件名（固定时间，便于断言） */
const at = new Date(2026, 11, 7, 13, 25, 42);
eq('合并/录制文件名', buildFilename({ title: '罪恶拼图 第08集完整版免费在线观看-爱美剧', ext: 'ts', hint: '608p', at }), '罪恶拼图 第08集 608p 20261207-1325.ts');
eq('无清晰度', buildFilename({ title: 'Some Video Title - YouTube', ext: 'webm', at }), 'Some Video Title 20261207-1325.webm');
eq('空标题兜底', buildFilename({ title: '', ext: 'mp4', at }), 'video 20261207-1325.mp4');

/* 直链下载命名 */
eq('远端文件名可用则沿用', buildDownloadName({ url: 'https://cdn.a.com/x/影片 01.mp4', remoteName: '影片 01.mp4', at }), '影片 01 20261207-1325.mp4');
eq('远端文件名太泛则换域名', buildDownloadName({ url: 'https://cdn.a.com/v/20261118/abc123xyz987/video.mp4', remoteName: 'video.mp4', at }), 'abc123xyz987 20261207-1325.mp4');

/* 长度上限 */
const long = buildFilename({ title: '这是一个特别特别长的标题用来测试截断是否正常工作并且不会超出文件系统限制'.repeat(3), ext: 'mp4', at });
results.push(`${[...long].length <= 160 && long.endsWith('.mp4') ? 'PASS' : 'FAIL'}  超长标题截断  长度=${[...long].length}  ${[...long].slice(0, 12).join('')}…`);

console.log(results.join('\n'));
const failed = results.some((result) => result.startsWith('FAIL'));
console.log(`\n${failed ? 'SOME FAILED' : 'ALL PASS'}`);
if (failed) process.exitCode = 1;
