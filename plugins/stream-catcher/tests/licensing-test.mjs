/**
 * 授权模块离线测试：不发网络请求，用临时密钥对自签自验。
 * 运行：node tests/licensing-test.mjs
 */

import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign, createPublicKey } from 'node:crypto';
import vm from 'node:vm';
import path from 'node:path';

const SRC = path.join(import.meta.dirname, '..', 'licensing.js');
const CORE = path.join(import.meta.dirname, '..', 'licensing-core.js');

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

/* ---- 临时密钥对，仅用于测试 ---- */
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PUB_B64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

const b64url = (b) =>
  Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function issue(payload) {
  const body = 'SC1.' + b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = sign('sha256', Buffer.from(body, 'utf8'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363'
  });
  return body + '.' + b64url(sig);
}

/* ---- 载入 licensing.js，注入可用的全局环境 ---- */
function loadModule(store = new Map(), now = Date.now()) {
  const storage = {
    async get(keys) {
      const out = {};
      for (const k of keys) if (store.has(k)) out[k] = store.get(k);
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    },
    async remove(k) {
      store.delete(k);
    }
  };

  const sandbox = {
    crypto: globalThis.crypto,
    atob,
    btoa,
    TextEncoder,
    TextDecoder,
    storage,
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    chrome: { storage: { local: storage } },
    console
  };

  const code =
    readFileSync(CORE, 'utf8') +
    '\n' +
    readFileSync(SRC, 'utf8') +
    '\nglobalThis.__lic = { verifyLicense, getLicenseStatus, activateLicense, clearLicense, requireLicense, LIC_TRIAL_DAYS };';

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.__lic;
}

const now = Date.parse('2026-12-07T10:00:00.000Z');
const lic = loadModule(new Map(), now);

/* 1. 合法 key */
const goodKey = issue({
  v: 1,
  id: 'ORD-TEST-1',
  plan: 'pro',
  iat: '2026-12-01T00:00:00.000Z',
  exp: '2027-12-01T00:00:00.000Z'
});
let r = await lic.verifyLicense(goodKey, PUB_B64);
check('合法 key 验签通过', r.ok === true && r.payload.id === 'ORD-TEST-1');

/* 2. 永久 key */
const forever = issue({ v: 1, id: 'ORD-LIFE', plan: 'pro', iat: '2026-12-01T00:00:00.000Z', exp: null });
r = await lic.verifyLicense(forever, PUB_B64);
check('永久 key（无到期日）通过', r.ok === true, r.ok ? 'exp=null' : r.reason);

/* 3. 篡改内容 */
const tampered = goodKey.split('.');
const forged = JSON.parse(Buffer.from(tampered[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
forged.exp = '2099-12-01T00:00:00.000Z';
const forgedKey = 'SC1.' + b64url(Buffer.from(JSON.stringify(forged), 'utf8')) + '.' + tampered[2];
r = await lic.verifyLicense(forgedKey, PUB_B64);
check('改过期时间后签名失效', r.ok === false && /请输入合法的 license/.test(r.reason), r.reason);

/* 4. 带旧到期日的 key：license 已无期限，照样通过 */
const expired = issue({ v: 1, id: 'ORD-OLD', exp: '2026-01-01T00:00:00.000Z' });
r = await lic.verifyLicense(expired, PUB_B64);
check('带过期日的 key 仍然通过（无期限）', r.ok === true && r.payload.id === 'ORD-OLD', r.ok ? 'ok' : r.reason);

/* 4.1 前缀大小写不敏感 */
for (const prefix of ['sc1', 'Sc1', 'sC1']) {
  r = await lic.verifyLicense(prefix + goodKey.slice(3), PUB_B64);
  check('前缀写 ' + prefix + ' 也能通过', r.ok === true && r.payload.id === 'ORD-TEST-1', r.ok ? 'ok' : r.reason);
}

/* 4.2 但 key 内容仍然大小写敏感 —— 不能整串转大小写 */
{
  const parts = goodKey.split('.');
  r = await lic.verifyLicense('SC1.' + parts[1].toLowerCase() + '.' + parts[2], PUB_B64);
  check('payload 被转小写后失败且提示统一', r.ok === false && /请输入合法的 license/.test(r.reason), r.reason);

  r = await lic.verifyLicense('SC1.' + parts[1] + '.' + parts[2].toUpperCase(), PUB_B64);
  check('签名被转大写后失败', r.ok === false, r.reason);
}

/* 4.3 首尾引号与空白 */
r = await lic.verifyLicense('  "' + goodKey + '"\n', PUB_B64);
check('首尾带引号空白仍通过', r.ok === true, r.ok ? 'ok' : r.reason);

/* 5. 格式错误 */
r = await lic.verifyLicense('NOT-A-KEY', PUB_B64);
check('格式错误统一提示', r.ok === false && /请输入合法的 license/.test(r.reason), r.reason);

/* 6. 空值 */
r = await lic.verifyLicense('', PUB_B64);
check('空 key 给出提示', r.ok === false && /请输入合法的 license/.test(r.reason), r.reason);

/* 7. 试用状态：刚安装 */
const storeA = new Map();
const licA = loadModule(storeA, now);
let st = await licA.getLicenseStatus();
check('首次启动进入 7 天试用', st.state === 'trial' && st.remaining === 7, JSON.stringify(st));
check('安装时间被写入本地', storeA.get('installAt') === now);

/* 8. 试用第 3 天 */
storeA.set('installAt', now - 3 * 86400000);
st = await licA.getLicenseStatus();
check('第 3 天剩余 4 天', st.state === 'trial' && st.remaining === 4, JSON.stringify(st));

/* 9. 试用结束 */
storeA.set('installAt', now - 8 * 86400000);
st = await licA.getLicenseStatus();
check('超过 7 天后试用结束', st.state === 'expired', JSON.stringify(st));

/* 10. 试用结束后仍可验签解锁 */
await licA.activateLicense(goodKey, PUB_B64);
st = await licA.getLicenseStatus(PUB_B64);
check('激活后变为已授权', st.state === 'licensed' && st.orderId === 'ORD-TEST-1', JSON.stringify(st));
check('状态消息不携带原始授权码', !('key' in st) && !JSON.stringify(st).includes(goodKey));

/* 11. 闸门：已授权放行 */
let gate = 'blocked';
try {
  await licA.requireLicense(PUB_B64);
  gate = 'allowed';
} catch (_) {}
check('已授权时闸门放行', gate === 'allowed');

/* 12. 闸门：未授权拦截 */
const storeB = new Map([['installAt', now - 30 * 86400000]]);
const licB = loadModule(storeB, now);
let code = '';
try {
  await licB.requireLicense();
} catch (e) {
  code = e.code || '';
}
check('未授权时闸门拦截并带错误码', code === 'LICENSE_REQUIRED', code);

/* 13. 清除后回到 expired */
await licA.clearLicense();
st = await licA.getLicenseStatus(PUB_B64);
check('清除 key 后回到未授权', st.state === 'expired');

/* 14. 保存无效 key 时给出原因 */
storeB.set('licenseKey', 'SC1.abc.def');
st = await licB.getLicenseStatus();
check('无效 key 会提示原因', st.state === 'expired' && !!st.invalidReason, st.invalidReason);

console.log('\n' + (fail === 0 ? 'ALL PASS' : fail + ' FAILED'));
if (fail > 0) process.exit(1);
