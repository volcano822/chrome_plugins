#!/usr/bin/env node
/**
 * 打 Chrome 应用商店上传包。
 *
 * 只打包运行时需要的文件：清单、脚本、页面、样式与图标。
 * 测试、文档、素材、package.json 一律不进包，保持审核包干净。
 *
 * 用法：node scripts/package.mjs [--out <目录>]
 */

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const PLUGIN_DIR = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(PLUGIN_DIR, '..', '..');

const args = process.argv.slice(2);
const outFlag = args.indexOf('--out');
const OUT_DIR = outFlag >= 0 && args[outFlag + 1]
  ? path.resolve(args[outFlag + 1])
  : path.join(REPO_ROOT, 'dist');

const manifest = JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'manifest.json'), 'utf8'));

/* 运行时文件：与 manifest 保持同步的显式清单 */
const RUNTIME_FILES = [
  'manifest.json',
  'background.js',
  'naming.js',
  'licensing-core.js',
  'licensing.js',
  'offscreen.html',
  'offscreen.js',
  'popup.html',
  'popup.css',
  'popup.js'
];

function fail(message) {
  console.error('✗ ' + message);
  process.exit(1);
}

if (manifest.manifest_version !== 3) fail('manifest_version 必须是 3');

/* 图标：manifest 声明的每个尺寸都必须存在 */
const icons = manifest.icons || {};
if (!icons['128']) fail('manifest.icons 缺少 128 尺寸，商店审核会直接退回');
for (const [size, rel] of Object.entries(icons)) {
  if (!existsSync(path.join(PLUGIN_DIR, rel))) fail(`清单声明的图标不存在：${rel} (${size})`);
}

/* 清单里引用到的脚本、页面也必须在运行时清单内 */
const referenced = new Set([
  ...Object.values(icons),
  manifest.background?.service_worker,
  manifest.action?.default_popup
].filter(Boolean));
for (const rel of referenced) {
  if (!RUNTIME_FILES.includes(rel) && !rel.startsWith('icons/')) {
    fail(`manifest 引用了未纳入打包清单的文件：${rel}`);
  }
}

mkdirSync(OUT_DIR, { recursive: true });
const stage = mkdtempSync(path.join(tmpdir(), 'sc-pack-'));
const pluginStage = path.join(stage, 'stream-catcher');

for (const rel of RUNTIME_FILES) {
  const src = path.join(PLUGIN_DIR, rel);
  if (!existsSync(src)) fail(`缺少运行时文件：${rel}`);
  const dest = path.join(pluginStage, rel);
  mkdirSync(path.dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

for (const rel of Object.values(icons)) {
  const src = path.join(PLUGIN_DIR, rel);
  const dest = path.join(pluginStage, rel);
  mkdirSync(path.dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

const zipName = `stream-catcher-${manifest.version}.zip`;
const zipPath = path.join(OUT_DIR, zipName);
rmSync(zipPath, { force: true });

// -X 去掉多余的文件属性，保证同样输入产出同样字节
execFileSync('zip', ['-r', '-X', '-q', zipPath, '.'], { cwd: pluginStage, stdio: 'inherit' });

/* 回读校验：压缩包根目录必须有 manifest.json，且不含说明性文件 */
const listing = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
  .split('\n')
  .map((l) => l.trim())
  .filter(Boolean);

if (!listing.includes('manifest.json')) fail('压缩包根目录缺少 manifest.json');
const forbidden = listing.filter((f) => /^(tests\/|store\/|scripts\/|README|CHANGELOG|PRIVACY|PUBLISHING|package\.json|package-lock)/.test(f));
if (forbidden.length) fail('压缩包混入了非运行时文件：' + forbidden.join(', '));

const unzippedManifest = JSON.parse(
  execFileSync('unzip', ['-p', zipPath, 'manifest.json'], { encoding: 'utf8' })
);
if (unzippedManifest.version !== manifest.version) fail('压缩包内版本号与源清单不一致');

const bytes = statSync(zipPath).size;
const kb = (bytes / 1024).toFixed(1);

console.log(`✓ ${path.relative(process.cwd(), zipPath) || zipPath}`);
console.log(`  插件 ${manifest.name} v${unzippedManifest.version} · ${listing.length} 个文件 · ${kb} KB`);
console.log('  ' + listing.sort().join('\n  '));

rmSync(stage, { recursive: true, force: true });