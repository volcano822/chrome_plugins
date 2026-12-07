#!/usr/bin/env node
/**
 * license key 的签发与校验工具（离线，不需要服务器）。
 *
 *   node scripts/issue-license.mjs init
 *       生成一对 ECDSA P-256 密钥，私钥存到 ~/.stream-catcher/，并把公钥打印出来
 *
 *   node scripts/issue-license.mjs issue --id ORD20261207001 --days 365
 *       给某一单签发 key；--days 0 表示永久
 *
 *   node scripts/issue-license.mjs verify SC1.xxx.yyy
 *       校验一个 key 是否有效
 *
 * 私钥只在本机，丢了就无法再签发新 key（已发出的 key 仍然有效）。
 * 不要把私钥提交到仓库，也不要在任何在线服务上粘贴。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync, sign, verify, createPublicKey } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';

const PREFIX = 'SC1';
const KEY_DIR = path.join(homedir(), '.stream-catcher');
const PRIV = path.join(KEY_DIR, 'license-private.pem');
const PUB = path.join(KEY_DIR, 'license-public.pem');

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name, fallback = '') => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function init() {
  if (existsSync(PRIV)) {
    console.error('✗ 私钥已存在：' + PRIV);
    console.error('  为避免覆盖导致历史 key 无法复现，请先手动备份并移走。');
    process.exit(1);
  }
  mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 });

  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  writeFileSync(PRIV, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(PUB, publicKey.export({ type: 'spki', format: 'pem' }));

  const spkiB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  console.log('✓ 私钥：' + PRIV + '  （权限 600，请离线备份）');
  console.log('✓ 公钥：' + PUB);
  console.log('\n把下面这行填到 licensing.js 的 LIC_PUBLIC_KEY_B64：\n');
  console.log(spkiB64);
}

function issue() {
  if (!existsSync(PRIV)) {
    console.error('✗ 还没生成密钥，先运行：node scripts/issue-license.mjs init');
    process.exit(1);
  }
  const id = opt('id');
  if (!id) {
    console.error('✗ 缺少 --id，写订单号或买家标识，用于对账');
    process.exit(1);
  }
  const days = Number(opt('days', '365'));
  if (!Number.isFinite(days) || days < 0) {
    console.error('✗ --days 需要是 ≥0 的数字（0 表示永久）');
    process.exit(1);
  }

  const now = new Date();
  const payload = {
    v: 1,
    id,
    plan: 'pro',
    iat: now.toISOString(),
    exp: days === 0 ? null : new Date(now.getTime() + days * 86400000).toISOString()
  };
  if (opt('note')) payload.note = opt('note');

  const json = Buffer.from(JSON.stringify(payload)).toString('utf8');
  const body = PREFIX + '.' + b64url(Buffer.from(json, 'utf8'));
  const sig = sign('sha256', Buffer.from(body, 'utf8'), {
    key: readFileSync(PRIV),
    dsaEncoding: 'ieee-p1363'
  });
  const key = body + '.' + b64url(sig);

  console.log('订单：' + id);
  console.log('有效期：' + (payload.exp ? payload.exp.slice(0, 10) : '永久'));
  console.log('\n' + key + '\n');
  console.log('（直接整行复制给买家，不要换行或加空格）');
}

function check() {
  const key = args[1];
  if (!key) {
    console.error('✗ 用法：verify SC1.xxx.yyy');
    process.exit(1);
  }
  const parts = key.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) {
    console.error('✗ 格式不对');
    process.exit(1);
  }
  const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  const ok = verify(
    'sha256',
    Buffer.from(parts[0] + '.' + parts[1], 'utf8'),
    { key: createPublicKey(readFileSync(PUB)), dsaEncoding: 'ieee-p1363' },
    Buffer.from(parts[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  );
  console.log(JSON.stringify({ signature: ok ? 'valid' : 'invalid', payload }, null, 2));
  if (!ok) process.exit(1);
}

if (cmd === 'init') init();
else if (cmd === 'issue') issue();
else if (cmd === 'verify') check();
else {
  console.log(readFileSync(new URL(import.meta.url)).toString().split('\n').slice(1, 22).join('\n').replace(/^ \* ?/gm, ''));
  process.exit(1);
}