/* 授权与试用：离线 ECDSA P-256 签名校验，不依赖服务器 */

const LIC_PREFIX = 'SC1';
const LIC_TRIAL_DAYS = 7;

/* 公钥（SPKI, base64）。私钥保存在本机 ~/.stream-catcher/，绝不入库。 */
const LIC_PUBLIC_KEY_B64 = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEw7cRQaijv1pZVLrjQs9lTdOYAttuxy0UQVAYHi16AsvUsttzj7ZIrRcq4zgiAsewbqzV8wt3IxwoMC7ELBRvkA==';

/* 购买页地址：付款、选套餐、拿 key 都在这里 */
const LIC_BUY_URL = 'https://volcano822.github.io/chrome_plugins/';

function licB64ToBytes(b64) {
  const bin = atob(String(b64).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let licPubKey = null;
async function licLoadKey(b64) {
  if (licPubKey) return licPubKey;
  licPubKey = await crypto.subtle.importKey(
    'spki',
    licB64ToBytes(b64),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  );
  return licPubKey;
}

/**
 * 规范化用户输入的 key：去掉首尾引号、反引号与空白。
 * 只动首尾包裹字符，绝不动中间内容 —— payload 与签名区分大小写。
 */
function normalizeLicenseKey(key) {
  return String(key || '')
    .replace(/^["'`\u201c\u201d\u2018\u2019\s]+|["'`\u201c\u201d\u2018\u2019\s]+$/g, '')
    .trim();
}

/**
 * 校验一个 license key。
 * 返回 { ok, payload } 或 { ok:false, reason }
 */
async function verifyLicense(key, publicKeyB64 = LIC_PUBLIC_KEY_B64) {
  const raw = normalizeLicenseKey(key);
  if (!raw) return { ok: false, reason: '请输入 license key' };

  const parts = raw.split('.');
  if (parts.length !== 3) {
    return { ok: false, reason: '格式不对，应形如 SC1.xxx.yyy' };
  }
  // 前缀大小写不敏感（sc1 / Sc1 / sC1 都收），内部统一按 SC1 参与验签；
  // payload 和签名是 base64url，本身区分大小写，不能一起转。
  if (parts[0].toUpperCase() !== LIC_PREFIX) {
    if (/^S[CI1][1Il|]$/i.test(parts[0])) {
      return { ok: false, reason: '前缀是 S-C-数字1，不是字母 I 或 l' };
    }
    return { ok: false, reason: '格式不对，应形如 SC1.xxx.yyy' };
  }
  const prefix = LIC_PREFIX;

  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(licB64ToBytes(parts[1])));
  } catch (_) {
    return { ok: false, reason: 'key 内容无法解析' };
  }

  let good = false;
  try {
    const pub = await licLoadKey(publicKeyB64);
    const sig = licB64ToBytes(parts[2]);
    // P-256 的 r||s 固定 64 字节；长度不对基本都是复制时被截断了
    if (sig.length !== 64) {
      return { ok: false, reason: 'key 不完整，请整段重新复制' };
    }
    const data = new TextEncoder().encode(prefix + '.' + parts[1]);
    good = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, sig, data);
  } catch (_) {
    good = false;
  }
  if (!good) return { ok: false, reason: '签名无效，key 可能被改过' };

  if (payload.exp) {
    const exp = Date.parse(payload.exp);
    if (!Number.isFinite(exp)) return { ok: false, reason: '有效期格式错误', payload };
    if (Date.now() > exp) {
      return { ok: false, reason: 'key 已于 ' + payload.exp.slice(0, 10) + ' 过期', payload };
    }
  }

  return { ok: true, payload };
}

/**
 * 当前授权状态：
 *   licensed —— 已授权（可能带到期日）
 *   trial    —— 试用中，remaining 为剩余天数
 *   expired  —— 试用结束且没有有效 key
 */
async function getLicenseStatus(publicKeyB64 = LIC_PUBLIC_KEY_B64) {
  const store = await chrome.storage.local.get(['licenseKey', 'installAt']);
  let installAt = store.installAt;

  if (!installAt) {
    installAt = Date.now();
    await chrome.storage.local.set({ installAt });
  }

  if (store.licenseKey) {
    const v = await verifyLicense(store.licenseKey, publicKeyB64);
    if (v.ok) {
      return {
        state: 'licensed',
        key: store.licenseKey,
        exp: v.payload.exp || null,
        orderId: v.payload.id || null
      };
    }
    // 存了但无效：按过期处理，并把原因带出去
    return {
      state: 'expired',
      remaining: 0,
      invalidReason: v.reason
    };
  }

  const usedMs = Date.now() - installAt;
  const leftMs = LIC_TRIAL_DAYS * 86400000 - usedMs;
  if (leftMs > 0) {
    return {
      state: 'trial',
      remaining: Math.ceil(leftMs / 86400000),
      endsAt: new Date(installAt + LIC_TRIAL_DAYS * 86400000).toISOString()
    };
  }

  return { state: 'expired', remaining: 0 };
}

/** 付费能力闸门：录制与合并需要有效授权或试用期内 */
async function requireLicense(publicKeyB64 = LIC_PUBLIC_KEY_B64) {
  const s = await getLicenseStatus(publicKeyB64);
  if (s.state === 'trial' || s.state === 'licensed') return s;
  const err = new Error(
    '试用已结束。录制与合并需要 license，检测和复制地址仍然免费。'
  );
  err.code = 'LICENSE_REQUIRED';
  err.buyUrl = LIC_BUY_URL;
  throw err;
}

async function activateLicense(key, publicKeyB64 = LIC_PUBLIC_KEY_B64) {
  const v = await verifyLicense(key, publicKeyB64);
  if (!v.ok) return { ok: false, error: v.reason };
  await chrome.storage.local.set({ licenseKey: normalizeLicenseKey(key) });
  return { ok: true, exp: v.payload.exp || null, orderId: v.payload.id || null };
}

async function clearLicense() {
  await chrome.storage.local.remove('licenseKey');
}