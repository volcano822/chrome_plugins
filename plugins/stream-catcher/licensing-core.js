/* 自动生成，请勿手改。
 * 源文件：lib/licensing-core.mjs
 * 重新生成：npm run lic:sync（CI 用 npm run lic:check 检查是否漂移）
 */
(function () {
  'use strict';

  /**
   * license 的唯一实现（浏览器扩展与 Node 共用同一份算法）。
   *
   * 这里只做与运行环境无关的事：编解码、签名、验签。
   * 不碰 chrome.storage、不碰试用状态机 —— 那些由各插件自己的 licensing.js 负责。
   *
   * 算法：ECDSA P-256 + SHA-256，签名是 r‖s 的 64 字节原始格式（不是 DER）。
   * 全部走 WebCrypto，所以同一份代码在 Chrome 扩展和 Node 18+ 都能跑。
   */

  /* key 的固定前缀；插件可以使用不同前缀，避免把 A 插件的 key 粘到 B 插件里还能用 */
  const LIC_DEFAULT_PREFIX = 'SC1';

  /* 校验失败统一用这一句，不把内部细节抛给用户 */
  const LIC_BAD_KEY = '请输入合法的 license';

  /* ---------------- base64 / base64url ---------------- */

  function licB64ToBytes(b64) {
    const bin = atob(String(b64).replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function licBytesToB64Url(bytes) {
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /* ---------------- PEM ---------------- */

  function licPemToDer(pem) {
    const body = String(pem)
      .replace(/-----BEGIN [^-]+-----/g, '')
      .replace(/-----END [^-]+-----/g, '')
      .replace(/\s+/g, '');
    if (!body) throw new Error('PEM 内容为空');
    return licB64ToBytes(body);
  }

  /* ---------------- 规范化与拆解 ---------------- */

  /**
   * 规范化用户输入的 key：去掉首尾引号、反引号、空白。
   * 只动首尾包裹字符，绝不动中间内容 —— payload 与签名区分大小写。
   */
  function licNormalizeKey(key) {
    return String(key || '')
      .replace(/^["'`\u201c\u201d\u2018\u2019\s]+|["'`\u201c\u201d\u2018\u2019\s]+$/g, '')
      .trim();
  }

  /**
   * 把 key 拆成三段并解析 payload。
   * 返回 { prefix, payload, payloadB64, sigB64, signingInput }，失败返回 null。
   */
  function licDecodeKey(key, prefix = LIC_DEFAULT_PREFIX) {
    const raw = licNormalizeKey(key);
    if (!raw) return null;

    const parts = raw.split('.');
    if (parts.length !== 3) return null;

    // 前缀大小写不敏感（sc1 / Sc1 / sC1 都收），内部统一按大写参与验签；
    // payload 和签名是 base64url，本身区分大小写，不能一起转。
    if (parts[0].toUpperCase() !== String(prefix).toUpperCase()) return null;

    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(licB64ToBytes(parts[1])));
    } catch (_) {
      return null;
    }
    if (!payload || typeof payload !== 'object') return null;

    return {
      prefix: String(prefix).toUpperCase(),
      payload,
      payloadB64: parts[1],
      sigB64: parts[2],
      signingInput: String(prefix).toUpperCase() + '.' + parts[1]
    };
  }

  /* ---------------- 密钥导入 ---------------- */

  const licPubCache = new Map();

  async function licImportPublicKey(publicKeyB64) {
    const b64 = String(publicKeyB64 || '').trim();
    if (licPubCache.has(b64)) return licPubCache.get(b64);
    const p = crypto.subtle.importKey(
      'spki',
      licB64ToBytes(b64),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    licPubCache.set(b64, p);
    return p;
  }

  async function licImportPrivateKey(privatePem, extractable = false) {
    return crypto.subtle.importKey(
      'pkcs8',
      licPemToDer(privatePem),
      { name: 'ECDSA', namedCurve: 'P-256' },
      extractable,
      ['sign']
    );
  }

  /* 从私钥 PEM 推出可以塞进插件代码里的公钥（SPKI, base64） */
  async function licPublicKeyB64FromPrivate(privatePem) {
    // 要导出公钥，私钥必须以 extractable 方式导入（仅签发工具用到，插件里不会）
    const priv = await licImportPrivateKey(privatePem, true);
    const jwk = await crypto.subtle.exportKey('jwk', priv);
    const pub = await crypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, ext: true },
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['verify']
    );
    const spki = await crypto.subtle.exportKey('spki', pub);
    let bin = '';
    for (const b of new Uint8Array(spki)) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  /* ---------------- 签发 / 验签 ---------------- */

  /**
   * 用私钥给 payload 签名，产出 key。
   * payload 里请至少带 v、id、iat；exp 已不再校验，写 null 表示永久。
   */
  async function licSignPayload(payload, privatePem, prefix = LIC_DEFAULT_PREFIX) {
    const p = String(prefix).toUpperCase();
    const payloadB64 = licBytesToB64Url(new TextEncoder().encode(JSON.stringify(payload)));
    const signingInput = p + '.' + payloadB64;
    const key = await licImportPrivateKey(privatePem);
    const sig = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      new TextEncoder().encode(signingInput)
    );
    const sigBytes = new Uint8Array(sig);
    if (sigBytes.length !== 64) throw new Error('签名长度异常：' + sigBytes.length);
    return signingInput + '.' + licBytesToB64Url(sigBytes);
  }

  /**
   * 校验 key。返回 { ok:true, payload } 或 { ok:false, reason }。
   * reason 永远是同一句，调用方不必也不该区分内部原因。
   */
  async function licVerifyKey(key, publicKeyB64, prefix = LIC_DEFAULT_PREFIX) {
    const d = licDecodeKey(key, prefix);
    if (!d) return { ok: false, reason: LIC_BAD_KEY };

    const sig = licB64ToBytes(d.sigB64);
    // P-256 的 r‖s 固定 64 字节；长度不对基本都是复制时被截断了
    if (sig.length !== 64) return { ok: false, reason: LIC_BAD_KEY };

    let good = false;
    try {
      const pub = await licImportPublicKey(publicKeyB64);
      good = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        pub,
        sig,
        new TextEncoder().encode(d.signingInput)
      );
    } catch (_) {
      good = false;
    }
    if (!good) return { ok: false, reason: LIC_BAD_KEY };
    return { ok: true, payload: d.payload };
  }

  globalThis.LicCore = {
    LIC_DEFAULT_PREFIX,
    LIC_BAD_KEY,
    licB64ToBytes,
    licBytesToB64Url,
    licPemToDer,
    licNormalizeKey,
    licDecodeKey,
    licImportPublicKey,
    licImportPrivateKey,
    licPublicKeyB64FromPrivate,
    licSignPayload,
    licVerifyKey
  };
})();
