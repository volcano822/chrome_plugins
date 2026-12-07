#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const pluginsDir = path.resolve('plugins');
const requiredFiles = ['manifest.json', 'README.md'];
const errors = [];

if (!fs.existsSync(pluginsDir)) {
  console.error('缺少 plugins/ 目录');
  process.exit(1);
}

const pluginDirs = fs.readdirSync(pluginsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

if (pluginDirs.length === 0) {
  errors.push('plugins/ 下没有发现插件');
}

for (const name of pluginDirs) {
  const dir = path.join(pluginsDir, name);

  for (const file of requiredFiles) {
    if (!fs.existsSync(path.join(dir, file))) {
      errors.push(`${name}: 缺少 ${file}`);
    }
  }

  const manifestPath = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) continue;

  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.manifest_version !== 3) {
      errors.push(`${name}: manifest_version 必须为 3`);
    }
    for (const field of ['name', 'version', 'description']) {
      if (typeof manifest[field] !== 'string' || !manifest[field].trim()) {
        errors.push(`${name}: manifest.json 缺少有效的 ${field}`);
      }
    }
    console.log(`PASS  ${name}: manifest.json`);
  } catch (error) {
    errors.push(`${name}: manifest.json 解析失败：${error.message}`);
  }
}

if (errors.length) {
  console.error(errors.map((error) => `FAIL  ${error}`).join('\n'));
  process.exit(1);
}

console.log(`\nALL PASS · ${pluginDirs.length} 个插件`);
