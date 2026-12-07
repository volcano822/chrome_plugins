/**
 * 多插件 license 签发/验证的端到端测试。
 *
 * 全程在临时 HOME 里跑，不碰真实密钥；每个插件一把独立私钥，验证跨插件不能互用。
 * 运行：node tests/license-cli-test.mjs
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../..');
const CLI = path.join(ROOT, 'scripts/license.mjs');

const home = mkdtempSync(path.join(tmpdir(), 'lic-home-'));

function run(args) {
  try {
    const out = execFileSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

function json(out) {
  const i = out.indexOf('{');
  const j = out.lastIndexOf('}');
  return JSON.parse(out.slice(i, j + 1));
}

const grabKey = (out) => (out.match(/[A-Z0-9]{2,4}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g) || []).pop();

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log('PASS  ' + name + (detail ? '  -> ' + detail : ''));
  } else {
    fail++;
    console.log('FAIL  ' + name + (detail ? '  -> ' + detail : ''));
  }
}

try {
  /* 0. 前缀必须显式给，且不能复用别人的 */
  const noPrefix = run(['init', '--plugin', 'gamma']);
  check('不给前缀时拒绝初始化', noPrefix.code !== 0 && /显式指定前缀/.test(noPrefix.out), noPrefix.out.split('\n')[0]);

  const badPrefix = run(['init', '--plugin', 'gamma', '--prefix', 'TOOLONG']);
  check('前缀格式不合法被拒', badPrefix.code !== 0 && /不合法/.test(badPrefix.out));

  const stealSc1 = run(['init', '--plugin', 'gamma', '--prefix', 'sc1']);
  check('复用 SC1 被拒（stream-catcher 专用）', stealSc1.code !== 0 && /已被插件 stream-catcher/.test(stealSc1.out), stealSc1.out.split('\n')[0]);

  // 极端情况：有私钥、但 meta 丢了也没在注册表登记 → 不能猜前缀，必须报错
  const g = run(['init', '--plugin', 'gamma', '--prefix', 'G1']);
  check('gamma 用合法前缀能初始化', g.code === 0);
  rmSync(path.join(home, '.chrome-plugins/gamma/license.json'));
  const noMeta = run(['issue', '--plugin', 'gamma', '--id', 'X-1']);
  check('有私钥但没有前缀配置时拒绝签发', noMeta.code !== 0 && /前缀/.test(noMeta.out), noMeta.out.split('\n')[0]);
  check('显式给 --prefix 后又能签发', run(['issue', '--plugin', 'gamma', '--prefix', 'G1', '--id', 'X-2']).code === 0);

  /* 1. 给两个插件各自初始化密钥 */
  const a = run(['init', '--plugin', 'alpha', '--prefix', 'A1']);
  check('alpha 初始化成功', a.code === 0 && /私钥：/.test(a.out), a.out.split('\n')[0]);

  const privA = path.join(home, '.chrome-plugins/alpha/license-private.pem');
  check('私钥落在 ~/.chrome-plugins/<插件>/', existsSync(privA), privA);
  check('私钥权限是 600', existsSync(privA) && (statSync(privA).mode & 0o777) === 0o600);

  const b = run(['init', '--plugin', 'beta', '--prefix', 'B1']);
  check('beta 初始化成功', b.code === 0);

  const pubA = (run(['pubkey', '--plugin', 'alpha']).out || '').trim();
  const pubB = (run(['pubkey', '--plugin', 'beta']).out || '').trim();
  check('两个插件公钥不同（密钥隔离）', pubA && pubB && pubA !== pubB);

  /* 1.1 两个插件之间也不能撞前缀 */
  const dup = run(['init', '--plugin', 'beta2', '--prefix', 'A1']);
  check('插件间前缀重复被拒', dup.code !== 0 && /已被插件 alpha/.test(dup.out), dup.out.split('\n')[0]);

  /* 2. 重复初始化要被挡住，避免覆盖掉能签发的私钥 */
  const again = run(['init', '--plugin', 'alpha', '--prefix', 'A1']);
  check('重复 init 被拒绝', again.code !== 0 && /已存在私钥/.test(again.out));

  /* 3. 签发 → 验证 */
  const issued = run(['issue', '--plugin', 'alpha', '--id', 'ORD-A-1']);
  const keyA = grabKey(issued.out);
  check('alpha 能签发 key', issued.code === 0 && !!keyA);

  const vA = json(run(['verify', '--plugin', 'alpha', keyA]).out);
  check('alpha 的 key 验签通过', vA.ok === true && vA.payload.id === 'ORD-A-1', JSON.stringify(vA));
  check('签发出来是永久（exp 为 null）', vA.payload.exp === null);
  check('前缀按插件配置', keyA.startsWith('A1.'), keyA.slice(0, 3));

  /* 4. 反向：跨插件不能互用 */
  const cross = run(['verify', '--plugin', 'beta', keyA]);
  check('alpha 的 key 拿去 beta 验证被拒', cross.code !== 0 && /"ok": false/.test(cross.out.replace(/"ok":false/, '"ok": false')));

  /* 5. 反向：篡改签名。
     必须动签名中段：base64 末位含被丢弃的填充位，只改最后一位解出来的字节可能完全一样，
     用例就会假通过（这个坑本项目踩过一次）。 */
  const [p0, p1, sig] = keyA.split('.');
  const mid = Math.floor(sig.length / 2);
  const swapped = sig[mid] === 'A' ? 'B' : 'A';
  const tampered = [p0, p1, sig.slice(0, mid) + swapped + sig.slice(mid + 1)].join('.');
  check('篡改签名被拒', run(['verify', '--plugin', 'alpha', tampered]).code !== 0);

  /* 5.1 反向：改 payload 但沿用旧签名 */
  const fakePayload = Buffer.from(
    JSON.stringify({ v: 1, id: 'ORD-A-999', plan: 'pro', iat: '2026-12-07T00:00:00.000Z', exp: null })
  )
    .toString('base64url');
  const forged = [p0, fakePayload, sig].join('.');
  check('改 payload 沿用旧签名被拒', run(['verify', '--plugin', 'alpha', forged]).code !== 0);

  /* 6. 反向：前缀不对（拿 SC1 去验 A1 的插件） */
  const wrongPrefix = 'SC1' + keyA.slice(2);
  check('前缀不匹配被拒', run(['verify', '--plugin', 'alpha', wrongPrefix]).code !== 0);

  /* 7. 前缀大小写不敏感 */
  const lower = 'a1' + keyA.slice(2);
  check('小写前缀仍可验签', json(run(['verify', '--plugin', 'alpha', lower]).out).ok === true);

  /* 8. 不指定插件时自动认出归属 */
  const auto = json(run(['verify', keyA]).out);
  check('不指定 --plugin 也能认出是 alpha', auto.ok === true && auto.plugins.includes('alpha'), JSON.stringify(auto));

  /* 9. 坏了就是坏了：结构错统一一句话 */
  const junk = json(run(['verify', '--plugin', 'alpha', 'A1.xx.yy']).out);
  check('非法 key 统一提示', junk.ok === false && junk.reason === '请输入合法的 license');

  /* 10. 公钥一致性自检 */
  const checkRes = run(['check']);
  check('check 在只有临时插件时也不误报', checkRes.code === 0, checkRes.out.trim().split('\n').slice(-1)[0]);

  /* 11. 私钥内容没被写进任何会被提交的位置 */
  const anyKeyInRepo = readFileSync(path.join(ROOT, 'licenses.json'), 'utf8');
  check('licenses.json 里没有私钥内容', !/PRIVATE KEY/.test(anyKeyInRepo));
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log('');
if (fail === 0) console.log('ALL PASS');
else {
  console.log(`${fail} 项失败 / ${pass} 项通过`);
  process.exitCode = 1;
}