#!/usr/bin/env node
/* 仅打包运行文件。运行 node scripts/package.mjs [--out <目录>]。 */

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

const BASE_FILES = [
  'manifest.json',
  'background.js',
  'ball.js',
  'selection.js',
  'content.js',
  'content.css',
  'theme.css',
  'popup.html',
  'popup.css',
  'popup.js',
  'options.html',
  'options.css',
  'options.js',
  'feedback-dialog.js',
  'sidepanel.html',
  'sidepanel.css'
];

const LIB_FILES = readdirSync(path.join(PLUGIN_DIR, 'lib'))
  .filter((name) => name.endsWith('.js'))
  .map((name) => 'lib/' + name);

const RUNTIME_FILES = [...BASE_FILES, ...LIB_FILES];

function fail(message) {
  console.error('✗ ' + message);
  process.exit(1);
}

if (manifest.manifest_version !== 3) fail('manifest_version 必须是 3');

const icons = manifest.icons || {};
if (!icons['128']) fail('manifest.icons 缺少 128 × 128 图标');
for (const [size, rel] of Object.entries(icons)) {
  if (!existsSync(path.join(PLUGIN_DIR, rel))) fail(`找不到图标 ${rel} (${size})`);
}

const referenced = new Set([
  ...Object.values(icons),
  manifest.background?.service_worker,
  manifest.action?.default_popup,
  manifest.options_ui?.page,
  manifest.side_panel?.default_path,
  ...(manifest.content_scripts || []).flatMap((item) => item.js || []),
  ...(manifest.web_accessible_resources || []).flatMap((item) => item.resources || [])
].filter(Boolean));
for (const rel of referenced) {
  if (!RUNTIME_FILES.includes(rel) && !rel.startsWith('icons/')) {
    fail(`打包清单缺少 manifest 引用的 ${rel}`);
  }
}

mkdirSync(OUT_DIR, { recursive: true });
const stage = mkdtempSync(path.join(tmpdir(), 'byok-pack-'));
const pluginStage = path.join(stage, 'byok-translator');

for (const rel of RUNTIME_FILES) {
  const src = path.join(PLUGIN_DIR, rel);
  if (!existsSync(src)) fail(`缺少运行文件 ${rel}`);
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

const zipName = `byok-translator-${manifest.version}.zip`;
const zipPath = path.join(OUT_DIR, zipName);
rmSync(zipPath, { force: true });

execFileSync('zip', ['-r', '-X', '-q', zipPath, '.'], { cwd: pluginStage, stdio: 'inherit' });

const listing = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean);

if (!listing.includes('manifest.json')) fail('压缩包根目录缺少 manifest.json');
const forbidden = listing.filter((name) =>
  /^(tests\/|store\/|scripts\/|README|CHANGELOG|PRIVACY|SECURITY|package\.json|package-lock)/.test(name)
);
if (forbidden.length) fail('压缩包包含非运行文件 ' + forbidden.join(', '));

const unzippedManifest = JSON.parse(
  execFileSync('unzip', ['-p', zipPath, 'manifest.json'], { encoding: 'utf8' })
);
if (unzippedManifest.version !== manifest.version) fail('压缩包内版本号与源清单不一致');

const bytes = statSync(zipPath).size;
const kb = (bytes / 1024).toFixed(1);

console.log(`✓ ${path.relative(process.cwd(), zipPath) || zipPath}`);
console.log(`  插件 ${manifest.name} v${unzippedManifest.version} · ${listing.length} 个条目 · ${kb} KB`);
console.log('  ' + listing.sort().join('\n  '));

rmSync(stage, { recursive: true, force: true });