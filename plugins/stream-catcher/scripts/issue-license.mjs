#!/usr/bin/env node
/**
 * 兼容入口：保留 `npm run license` 的旧用法，实现已统一到仓库根 scripts/license.mjs。
 *
 *   node scripts/issue-license.mjs init
 *   node scripts/issue-license.mjs issue --id ORD20261207001 [--note 备注] [--out 文件]
 *   node scripts/issue-license.mjs verify SC1.xxx.yyy
 *
 * 密钥位置不变（~/.stream-catcher/），已经发出去的 key 继续有效。
 * 多插件请直接用仓库根：npm run lic -- issue --plugin <插件名> --id <订单号>
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN = 'stream-catcher';
const ROOT_CLI = path.resolve(fileURLToPath(import.meta.url), '../../../../scripts/license.mjs');

const argv = process.argv.slice(2);
const cmd = argv[0];

function run(args) {
  try {
    execFileSync(process.execPath, [ROOT_CLI, ...args], { stdio: 'inherit' });
  } catch (e) {
    process.exit(e.status || 1);
  }
}

switch (cmd) {
  case 'init':
    run(['init', '--plugin', PLUGIN]);
    break;

  case 'issue': {
    const i = argv.indexOf('--id');
    if (i < 0) {
      console.error('✗ 需要 --id <订单号>');
      process.exit(1);
    }
    const out = ['issue', '--plugin', PLUGIN, '--id', argv[i + 1]];
    const note = argv.indexOf('--note');
    if (note >= 0) out.push('--note', argv[note + 1]);
    const file = argv.indexOf('--out');
    if (file >= 0) out.push('--out', argv[file + 1]);
    // 旧脚本支持 --days，现在 license 已无期限，出现就明确提示而不是静默忽略
    if (argv.includes('--days')) {
      console.error('提示：license 已改为永久，--days 不再生效（参数被忽略）');
    }
    run(out);
    break;
  }

  case 'verify': {
    const key = argv[1];
    if (!key) {
      console.error('✗ 用法：verify SC1.xxx.yyy');
      process.exit(1);
    }
    run(['verify', '--plugin', PLUGIN, key]);
    break;
  }

  default:
    console.log(`用法：
  node scripts/issue-license.mjs init
  node scripts/issue-license.mjs issue --id <订单号> [--note 备注] [--out 文件]
  node scripts/issue-license.mjs verify <key>

真正的实现在仓库根 scripts/license.mjs，支持多插件：
  npm run lic -- list
  npm run lic -- issue --plugin <插件名> --id <订单号>`);
    if (!cmd) process.exitCode = 1;
}