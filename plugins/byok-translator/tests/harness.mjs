/* 小测试脚手架：无第三方依赖，失败即进程退出码 1。 */
import assert from 'node:assert/strict';

let failed = 0;
let passed = 0;

export function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error('    ' + (error && error.message ? error.message.split('\n')[0] : error));
  }
}

export function summary(file) {
  console.log(`${file}: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}