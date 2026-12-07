#!/usr/bin/env node
/**
 * 多插件共用的 license 命令行。密钥按插件隔离，算法只有一份（lib/licensing-core.mjs）。
 *
 *   node scripts/license.mjs list
 *   node scripts/license.mjs init   --plugin <名字> [--prefix SC1]
 *   node scripts/license.mjs pubkey --plugin <名字>
 *   node scripts/license.mjs issue  --plugin <名字> --id <订单号> [--note 备注] [--out 文件]
 *   node scripts/license.mjs verify [--plugin <名字>] <key>
 *   node scripts/license.mjs check
 *
 * 密钥存放（不进仓库）：
 *   licenses.json 里声明了 keyring 的用它，否则用 ~/.chrome-plugins/<插件名>/
 *   stream-catcher 沿用原有的 ~/.stream-catcher/，已发出的 key 继续有效。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LIC_DEFAULT_PREFIX,
  LIC_BAD_KEY,
  licVerifyKey,
  licSignPayload,
  licPublicKeyB64FromPrivate,
  licDecodeKey
} from '../lib/licensing-core.mjs';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../..');
const REGISTRY_FILE = path.join(ROOT, 'licenses.json');
const DEFAULT_KEYRING_ROOT = path.join(homedir(), '.chrome-plugins');

/* ---------------- 参数 ---------------- */

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];
const plugin = args.plugin;

/* ---------------- 注册表 ---------------- */

function loadRegistry() {
  if (!existsSync(REGISTRY_FILE)) return {};
  return JSON.parse(readFileSync(REGISTRY_FILE, 'utf8'));
}

const registry = loadRegistry();

function pluginConfig(name) {
  return registry[name] || {};
}

function keyringDir(name) {
  const cfg = pluginConfig(name);
  if (cfg.keyring) {
    const raw = String(cfg.keyring).replace(/^~(?=\/|$)/, homedir());
    return path.isAbsolute(raw) ? raw : path.join(ROOT, raw);
  }
  return path.join(DEFAULT_KEYRING_ROOT, name);
}

function privPath(name) {
  return path.join(keyringDir(name), 'license-private.pem');
}

function pubPath(name) {
  return path.join(keyringDir(name), 'license-public.pem');
}

function metaPath(name) {
  return path.join(keyringDir(name), 'license.json');
}

function readMeta(name) {
  const f = metaPath(name);
  if (!existsSync(f)) return {};
  try {
    return JSON.parse(readFileSync(f, 'utf8'));
  } catch (_) {
    return {};
  }
}

/** 已登记/已生成过密钥的插件当前用的前缀，用来查重 */
function allPrefixes(name) {
  const out = new Map();
  for (const other of knownPlugins()) {
    if (other === name) continue;
    const p = String(pluginConfig(other).prefix || readMeta(other).prefix || '').toUpperCase();
    if (p) out.set(p, other);
  }
  return out;
}

/** 前缀校验：2–4 位大写字母或数字，且不能和别的插件撞 */
function validatePrefix(name, prefix) {
  const p = String(prefix || '').toUpperCase();
  if (!/^[A-Z0-9]{2,4}$/.test(p)) {
    console.error('✗ 前缀「' + prefix + '」不合法：要求 2–4 位大写字母或数字，例如 SC1、AB2');
    process.exit(1);
  }
  const owner = allPrefixes(name).get(p);
  if (owner) {
    console.error('✗ 前缀「' + p + '」已被插件 ' + owner + ' 使用，换一个，否则用户粘错 key 时提示会说不清');
    process.exit(1);
  }
  return p;
}

/**
 * 读插件当前生效的前缀：命令行 > 注册表 > 上次 init 记录。
 * 不再回落到默认 SC1 —— 那是 stream-catcher 的，静默复用会让人以为 key 通用。
 */
function pluginPrefix(name) {
  const p = String(args.prefix || pluginConfig(name).prefix || readMeta(name).prefix || '').toUpperCase();
  if (!p) {
    console.error('✗ 插件 ' + name + ' 还没有配置前缀（' + LIC_DEFAULT_PREFIX + ' 是 stream-catcher 专用的）');
    console.error('  在 licenses.json 里给它加 "prefix"，或命令里加 --prefix <你自己的前缀>');
    process.exit(1);
  }
  return p;
}

/** 宽松版前缀：拿不到就返回空串，供批量扫描用（不中断进程） */
function softPrefix(name) {
  return String(args.prefix || pluginConfig(name).prefix || readMeta(name).prefix || '').toUpperCase();
}

/* 同一个东西的旧名字，保留调用点可读性 */
const prefixFor = pluginPrefix;

function requirePlugin() {
  if (!plugin) {
    console.error('✗ 需要 --plugin <插件名>（可先跑 node scripts/license.mjs list）');
    process.exit(1);
  }
  return plugin;
}

function requirePriv(name) {
  const f = privPath(name);
  if (!existsSync(f)) {
    console.error('✗ ' + name + ' 还没有私钥：' + f);
    console.error('  先跑 node scripts/license.mjs init --plugin ' + name);
    process.exit(1);
  }
  return readFileSync(f, 'utf8');
}

/* ---------------- 命令 ---------------- */

async function cmdInit() {
  const name = requirePlugin();

  // 模板里 init 用 prefixFor 的地方已换成显式取值：新插件必须先有前缀
  const configured =
    String(args.prefix || pluginConfig(name).prefix || readMeta(name).prefix || '').trim();
  if (!configured) {
    console.error('✗ 给新插件生成密钥时请显式指定前缀，例如：');
    console.error('  node scripts/license.mjs init --plugin ' + name + ' --prefix AB2');
    console.error('  （' + LIC_DEFAULT_PREFIX + ' 已被 stream-catcher 占用，不能复用）');
    process.exit(1);
  }
  const prefix = validatePrefix(name, configured);

  const dir = keyringDir(name);
  const priv = privPath(name);
  const pub = pubPath(name);

  if (existsSync(priv)) {
    console.error('✗ 已存在私钥：' + priv);
    console.error('  换个插件名，或自己把旧私钥移走（移走后就无法再签发旧 key）');
    process.exit(1);
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify'
  ]);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));

  const pem = (label, bytes) => {
    const b64 = Buffer.from(bytes).toString('base64');
    const lines = b64.match(/.{1,64}/g).join('\n');
    return '-----BEGIN ' + label + '-----\n' + lines + '\n-----END ' + label + '-----\n';
  };

  writeFileSync(priv, pem('PRIVATE KEY', pkcs8), { mode: 0o600 });
  chmodSync(priv, 0o600);
  writeFileSync(pub, pem('PUBLIC KEY', spki));
  writeFileSync(
    metaPath(name),
    JSON.stringify(
      {
        plugin: name,
        prefix,
        algorithm: 'ECDSA P-256 / SHA-256',
        createdAt: new Date().toISOString()
      },
      null,
      2
    ) + '\n'
  );

  const pubB64 = Buffer.from(spki).toString('base64');
  console.log('插件：' + name);
  console.log('私钥：' + priv + '（600，绝不入库）');
  console.log('公钥：' + pub);
  console.log('前缀：' + prefix);
  console.log('\n把下面这串填进插件的公钥常量（LIC_PUBLIC_KEY_B64）：\n');
  console.log(pubB64 + '\n');
}

async function cmdPubkey() {
  const name = requirePlugin();
  const privPem = requirePriv(name);
  const b64 = await licPublicKeyB64FromPrivate(privPem);
  console.log(b64);
}

async function cmdIssue() {
  const name = requirePlugin();
  const id = args.id;
  if (!id) {
    console.error('✗ 需要 --id <订单号>');
    process.exit(1);
  }
  const privPem = requirePriv(name);
  const prefix = prefixFor(name);

  const now = new Date();
  const payload = {
    v: 1,
    id: String(id),
    plan: args.plan || 'pro',
    iat: now.toISOString(),
    exp: null
  };
  if (args.note) payload.note = String(args.note);
  if (args.iss) payload.iss = String(args.iss);

  const key = await licSignPayload(payload, privPem, prefix);

  if (args.out) {
    writeFileSync(String(args.out), key + '\n');
    console.log('已写入：' + args.out);
  }

  console.log('插件：' + name + '   前缀：' + prefix);
  console.log('订单：' + payload.id + '   有效期：永久（插件不做期限校验）');
  console.log('\n' + key + '\n');
  console.log('（直接整行复制，不要换行或加空格）');
}

/** 找注册表里哪个插件的公钥能验过这串 key —— 用来排查「粘错插件」 */
/** 所有可能有密钥的插件：注册表里的 + ~/.chrome-plugins 下现存的 */
function knownPlugins() {
  const names = new Set(Object.keys(registry));
  if (existsSync(DEFAULT_KEYRING_ROOT)) {
    for (const d of readdirSync(DEFAULT_KEYRING_ROOT, { withFileTypes: true })) {
      if (d.isDirectory()) names.add(d.name);
    }
  }
  return [...names];
}

async function guessOwner(key) {
  const hits = [];
  for (const name of knownPlugins()) {
    const priv = privPath(name);
    const pubFile = pubPath(name);
    let pubB64 = null;
    if (existsSync(pubFile)) {
      pubB64 = readFileSync(pubFile, 'utf8')
        .replace(/-----BEGIN [^-]+-----|-----END [^-]+-----|\s/g, '');
    } else if (existsSync(priv)) {
      pubB64 = await licPublicKeyB64FromPrivate(readFileSync(priv, 'utf8'));
    }
    if (!pubB64) continue;
    const p = softPrefix(name);
    // 没有前缀配置的插件跳过，不要让自动识别把进程带走
    if (!p) continue;
    const v = await licVerifyKey(key, pubB64, p);
    if (v.ok) hits.push(name);
  }
  return hits;
}

async function cmdVerify() {
  const key = args._[1];
  if (!key) {
    console.error('✗ 用法：node scripts/license.mjs verify [--plugin 名字] <key>');
    process.exit(1);
  }

  if (!plugin) {
    const hits = await guessOwner(key);
    const d = hits.length ? licDecodeKey(key, pluginPrefix(hits[0])) : null;
    if (!hits.length) {
      console.log(JSON.stringify({ ok: false, reason: LIC_BAD_KEY }, null, 2));
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify({ ok: true, plugins: hits, payload: d && d.payload }, null, 2));
    return;
  }

  const name = requirePlugin();
  const pubFile = pubPath(name);
  if (!existsSync(pubFile)) {
    console.error('✗ ' + name + ' 没有公钥文件：' + pubFile);
    process.exit(1);
  }
  const pubB64 = readFileSync(pubFile, 'utf8').replace(/-----BEGIN [^-]+-----|-----END [^-]+-----|\s/g, '');
  const v = await licVerifyKey(key, pubB64, prefixFor(name));
  if (!v.ok) {
    console.log(JSON.stringify({ plugin: name, ok: false, reason: v.reason }, null, 2));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({ plugin: name, ok: true, payload: v.payload }, null, 2));
}

function cmdList() {
  const names = Object.keys(registry);
  if (!names.length) {
    console.log('licenses.json 里还没有登记任何插件');
    return;
  }
  for (const name of names) {
    const hasPriv = existsSync(privPath(name));
    console.log(
      [
        name.padEnd(18),
        ('前缀 ' + String(pluginConfig(name).prefix || readMeta(name).prefix || LIC_DEFAULT_PREFIX)).padEnd(10),
        (hasPriv ? '私钥 ✓' : '私钥 ✗').padEnd(8),
        keyringDir(name)
      ].join(' ')
    );
  }
}

/** 检查三处是否一致：私钥推出的公钥、公钥文件、插件代码里内嵌的公钥 */
async function cmdCheck() {
  let bad = 0;

  // 前缀查重：撞车不会导致验签串（钥匙不同），但会让用户粘错时提示含糊
  const seen = new Map();
  for (const name of knownPlugins()) {
    const p = String(pluginConfig(name).prefix || readMeta(name).prefix || '').toUpperCase();
    if (!p) continue;
    if (seen.has(p)) {
      bad++;
      console.log('FAIL  前缀 ' + p + ' 被 ' + seen.get(p) + ' 与 ' + name + ' 同时使用');
    } else {
      seen.set(p, name);
    }
  }
  for (const name of Object.keys(registry)) {
    const cfg = pluginConfig(name);
    const priv = privPath(name);
    if (!existsSync(priv)) {
      console.log('SKIP  ' + name + '（没有私钥：' + priv + '）');
      continue;
    }
    const derived = await licPublicKeyB64FromPrivate(readFileSync(priv, 'utf8'));

    if (existsSync(pubPath(name))) {
      const pubB64 = readFileSync(pubPath(name), 'utf8')
        .replace(/-----BEGIN [^-]+-----|-----END [^-]+-----|\s/g, '');
      if (pubB64 !== derived) {
        bad++;
        console.log('FAIL  ' + name + ' 公钥文件与私钥不匹配：' + pubPath(name));
      }
    }

    if (cfg.publicKeySource) {
      const src = readFileSync(path.join(ROOT, cfg.publicKeySource), 'utf8');
      const m = src.match(/LIC_PUBLIC_KEY_B64\s*=\s*['"]([^'"]+)['"]/);
      if (!m) {
        bad++;
        console.log('FAIL  ' + name + ' 在 ' + cfg.publicKeySource + ' 里找不到 LIC_PUBLIC_KEY_B64');
      } else if (m[1] !== derived) {
        bad++;
        console.log(
          'FAIL  ' + name + ' 代码内嵌公钥与私钥不匹配\n      代码：' + m[1] + '\n      私钥：' + derived
        );
      }
    }

    if (!bad) console.log('PASS  ' + name + ' 私钥 / 公钥 / 代码内嵌公钥一致');
  }
  if (bad) process.exitCode = 1;
  else console.log('\nALL PASS');
}

/* ---------------- 分发 ---------------- */

const commands = {
  init: cmdInit,
  pubkey: cmdPubkey,
  issue: cmdIssue,
  verify: cmdVerify,
  list: cmdList,
  check: cmdCheck
};

if (!cmd || !commands[cmd]) {
  console.log(`用法：
  node scripts/license.mjs list
  node scripts/license.mjs init   --plugin <名字> [--prefix SC1]
  node scripts/license.mjs pubkey --plugin <名字>
  node scripts/license.mjs issue  --plugin <名字> --id <订单号> [--note 备注] [--out 文件]
  node scripts/license.mjs verify [--plugin <名字>] <key>
  node scripts/license.mjs check`);
  if (!cmd) process.exitCode = 1;
} else {
  await commands[cmd]();
}