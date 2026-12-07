/**
 * 把 lib/licensing-core.mjs（唯一实现）生成为各插件可直接 <script>/importScripts 加载的经典脚本。
 *
 * 为什么要有这一步：MV3 的 Service Worker 用 importScripts、弹窗用 <script>，
 * 都不能直接 import ESM；扩展包也不能引用插件目录以外的文件。
 * 所以算法只有一份源，产物是生成出来的，并用 --check 在 CI 里防漂移。
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../..');
const SRC = path.join(ROOT, 'lib/licensing-core.mjs');
const OUTPUT_NAME = 'licensing-core.js';

const HEADER = `/* 自动生成，请勿手改。
 * 源文件：lib/licensing-core.mjs
 * 重新生成：npm run lic:sync（CI 用 npm run lic:check 检查是否漂移）
 */
`;

/** 从 ESM 源生成经典脚本：去掉 export 语句，包进 IIFE，再挂到 globalThis.LicCore */
function build(esmSource) {
  const exportMatch = esmSource.match(/\nexport \{([\s\S]*?)\};?\s*$/);
  if (!exportMatch) throw new Error('licensing-core.mjs 末尾找不到 export { ... }');

  const names = exportMatch[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!names.length) throw new Error('export 列表为空');

  const body = esmSource.slice(0, exportMatch.index).trimEnd();
  const list = names.map((n) => '    ' + n).join(',\n');

  return (
    HEADER +
    '(function () {\n' +
    "  'use strict';\n\n" +
    body.replace(/^/gm, '  ').replace(/[ \t]+$/gm, '') +
    '\n\n  globalThis.LicCore = {\n' +
    list +
    '\n  };\n' +
    '})();\n'
  );
}

/**
 * 目标插件 = licenses.json 里登记过的插件（也就是需要授权的那几个）。
 * 没登记授权的插件不会有这个文件，也不会被改动。
 */
function pluginDirs() {
  const regFile = path.join(ROOT, 'licenses.json');
  if (!existsSync(regFile)) return [];
  const reg = JSON.parse(readFileSync(regFile, 'utf8'));
  return Object.keys(reg)
    .map((name) => path.join(ROOT, 'plugins', name))
    .filter((p) => existsSync(path.join(p, 'manifest.json')));
}

function main() {
  const check = process.argv.includes('--check');
  const source = readFileSync(SRC, 'utf8');
  const generated = build(source);

  const targets = pluginDirs();
  if (!targets.length) {
    console.log('SKIP  licenses.json 里没有登记插件');
    return;
  }

  let stale = 0;
  for (const dir of targets) {
    const file = path.join(dir, OUTPUT_NAME);
    const name = path.basename(dir);
    const current = existsSync(file) ? readFileSync(file, 'utf8') : null;
    if (current === generated) {
      console.log('PASS  ' + name + '/' + OUTPUT_NAME);
      continue;
    }
    if (check) {
      stale++;
      console.log('FAIL  ' + name + '/' + OUTPUT_NAME + ' 与源文件不一致，请跑 npm run lic:sync');
    } else {
      writeFileSync(file, generated);
      console.log('SYNC  ' + name + '/' + OUTPUT_NAME);
    }
  }

  if (stale) process.exitCode = 1;
  else if (!check) console.log('\n完成 · ' + targets.length + ' 个插件');
  else console.log('\nALL PASS · ' + targets.length + ' 个插件');
}

main();