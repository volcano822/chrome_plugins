/* 每项 UI 测试使用独立的临时配置和私有 CDP 管道。 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export async function withBrowser(name, run, {extensionDir, windowSize, profile} = {}) {
  const binary = [
    process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'
  ].find((path) => path && existsSync(path));
  if (!binary) {
    console.log(name + ': skipped (Chrome not found)');
    return;
  }

  const temp = profile || mkdtempSync(join(tmpdir(), 'byok-ui-'));
  const browser = spawn(binary, [
    '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-sync',
    ...(windowSize ? ['--window-size=' + windowSize] : []),
    ...(extensionDir ? ['--enable-unsafe-extension-debugging'] : []),
    '--disable-gpu', '--remote-debugging-pipe', '--user-data-dir=' + temp, 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const handlers = new Map();
  let id = 0;
  let buffer = '';
  browser.stdio[4].setEncoding('utf8').on('data', (chunk) => {
    const parts = (buffer + chunk).split('\0');
    buffer = parts.pop();
    for (const part of parts) {
      if (!part) continue;
      const packet = JSON.parse(part);
      if (packet.id) pending.get(packet.id)?.(packet);
      else handlers.get(packet.method)?.(packet.params);
    }
  });
  let sessionId;
  function send(method, params = {}, targetSession = sessionId) {
    return new Promise((resolve, reject) => {
      const seq = ++id;
      const timer = setTimeout(() => {
        pending.delete(seq);
        reject(Error('Chrome timeout: ' + method));
      }, 10000);
      pending.set(seq, ({ result, error }) => {
        pending.delete(seq);
        clearTimeout(timer);
        if (error) reject(Error(error.message));
        else resolve(result);
      });
      browser.stdio[3].write(JSON.stringify({ id: seq, method, params, sessionId:targetSession }) + '\0');
    });
  }

  async function evaluate(expression) {
    const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    assert.ok(!reply.exceptionDetails, reply.exceptionDetails?.exception?.description || expression);
    return reply.result.value;
  }
  async function until(expression) {
    for (let i = 0; i < 80; i++) {
      if (await evaluate(expression)) return;
      await sleep(35);
    }
    const state = await evaluate(`({selected:window.getSelection()?.toString()?.slice(0,60),
      status:window.sel?.('[data-status]')?.textContent,last:window.calls?.at(-1)?.type,errors:window.errors})`);
    assert.fail('等待超时 ' + expression + ' ' + JSON.stringify(state));
  }
  function mouse(type, x, y, buttons = 0) {
    return send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
  }
  async function click(selector) {
    const { x, y } = await evaluate(`center(${selector})`);
    await mouse('mousePressed', x, y, 1);
    await mouse('mouseReleased', x, y);
  }
  try {
    const extension = extensionDir ? await send('Extensions.loadUnpacked', {path: extensionDir}) : null;
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }));
    await send('Emulation.setDeviceMetricsOverride', { width: 960, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.bringToFront');
    await run({ send, evaluate, until, mouse, click, handlers, extension });
  } finally {
    if (browser.exitCode === null && !browser.signalCode) {
      const exit = once(browser, 'exit');
      browser.kill('SIGKILL');
      await exit;
    }
    if (!profile) {
      // 子进程（zygote/渲染进程）可能比主进程晚退出并继续写盘，直接 rm 会 ENOTEMPTY，重试几次并最终容忍失败。
      for (let i = 0; i < 6; i += 1) {
        try {
          rmSync(temp, { recursive: true, force: true });
          break;
        } catch (error) {
          if (i === 5) {
            console.log(name + ': 临时目录清理失败（已忽略）: ' + error.code);
            break;
          }
          await sleep(200);
        }
      }
    }
  }
}
