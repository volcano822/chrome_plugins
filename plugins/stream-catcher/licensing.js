/* 授权与试用：离线验签，不依赖服务器。
 *
 * 算法与编解码都在 licensing-core.js（源文件 lib/licensing-core.mjs，由 npm run lic:sync 生成），
 * 多个插件共用同一份实现；这里只负责本插件的试用计时、存储与闸门。
 */

const LIC_PREFIX = 'SC1';
const LIC_TRIAL_DAYS = 7;

/* 校验失败统一用这一句，不把内部细节抛给用户 */
const LIC_BAD_KEY = LicCore.LIC_BAD_KEY;

/* 公钥（SPKI, base64）。私钥保存在本机，路径见仓库根 licenses.json，绝不入库。 */
const LIC_PUBLIC_KEY_B64 = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEw7cRQaijv1pZVLrjQs9lTdOYAttuxy0UQVAYHi16AsvUsttzj7ZIrRcq4zgiAsewbqzV8wt3IxwoMC7ELBRvkA==';

/* 购买页地址：付款、拿 key 都在这里 */
const LIC_BUY_URL = 'https://volcano822.github.io/chrome_plugins/';

/** 规范化用户输入的 key（去掉首尾引号/反引号/空白，实现见 licensing-core.js） */
function normalizeLicenseKey(key) {
  return LicCore.licNormalizeKey(key);
}

/**
 * 校验一个 license key。
 * 返回 { ok, payload } 或 { ok:false, reason }
 */
async function verifyLicense(key, publicKeyB64 = LIC_PUBLIC_KEY_B64) {
  return LicCore.licVerifyKey(key, publicKeyB64, LIC_PREFIX);
}

/**
 * 当前授权状态：
 *   licensed —— 已授权（无期限）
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
  return { ok: true, orderId: v.payload.id || null };
}

async function clearLicense() {
  await chrome.storage.local.remove('licenseKey');
}