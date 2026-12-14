/* 模拟 MediaRecorder 的异步事件顺序，不调用真实麦克风或摄像头。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';

const src = ['naming.js', 'offscreen.js'].map((file) =>
  readFileSync(new URL('../' + file, import.meta.url), 'utf8')).join('\n');

function setup() {
  const sent = [], tracks = [], recorders = [], revoked = [];
  let listen;
  class StubRecorder {
    static isTypeSupported() { return true; }
    constructor(stream, opts) {
      this.mimeType = opts.mimeType;
      recorders.push(this);
    }
    start() {
      if (this.fail) throw new Error('无法启动编码器');
      this.state = 'recording';
    }
    stop() { this.state = 'inactive'; }
  }
  class StubURL extends URL {
    static createObjectURL() { return 'blob:test/recording'; }
    static revokeObjectURL(url) { revoked.push(url); }
  }
  vm.runInNewContext(src, {
    chrome: { runtime: {
      onMessage: { addListener(fn) { listen = fn; } },
      sendMessage: async (msg) => { sent.push(msg); }
    } },
    navigator: { mediaDevices: { async getUserMedia() {
      const track = { stopped: false, stop() { this.stopped = true; } };
      tracks.push(track);
      return { getVideoTracks: () => [track], getTracks: () => [track] };
    } } },
    MediaRecorder: StubRecorder, URL: StubURL, Blob, TextDecoder, TextEncoder
  });
  const send = (type, data = {}) => new Promise((resolve) => {
    listen({ target: 'offscreen', type, ...data }, {}, resolve);
  });
  return { sent, tracks, recorders, revoked, StubRecorder, send };
}

test('启动失败释放轨道，之后能重新开始', async () => {
  const w = setup();
  w.StubRecorder.prototype.fail = true;
  assert.equal((await w.send('start')).ok, false);
  assert.equal(w.tracks[0].stopped, true);
  w.StubRecorder.prototype.fail = false;
  assert.equal((await w.send('start')).ok, true);
});

test('并发开始只申请一个流，重复停止等待最后一段数据，录制与合并标题独立', async () => {
  const w = setup();
  const start = () => w.send('start', { title: '录制测试', mimeType: 'mp4' });
  const results = await Promise.all([start(), start()]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(w.tracks.length, 1);
  await w.send('mergeBatch', { title: '其他视频', tasks: [] });
  const recorder = w.recorders[0];
  await w.send('stop');
  await w.send('stop');
  assert.equal(w.sent.some((msg) => msg.type === 'finished'), false);
  recorder.ondataavailable({ data: new Blob(['abc']) });
  recorder.onstop();
  await flush();
  const finished = w.sent.filter((msg) => msg.type === 'finished');
  assert.equal(finished.length, 1);
  assert.equal(finished[0].size, 3);
  assert.match(finished[0].filename, /^录制测试 .*\.mp4$/);
  assert.equal(w.tracks[0].stopped, true);
  await w.send('cleanupRecording', { url: finished[0].url });
  assert.deepEqual(w.revoked, [finished[0].url]);
});

test('录制错误后的 stop 事件不会生成损坏文件', async () => {
  const w = setup();
  await w.send('start');
  const recorder = w.recorders[0];
  recorder.onerror({ error: { name: 'UnknownError' } });
  recorder.onstop?.();
  await flush();
  assert.ok(w.sent.some((msg) => msg.type === 'error'));
  assert.ok(w.sent.every((msg) => msg.type !== 'finished'));
  assert.equal(w.tracks[0].stopped, true);
});

test('无有效数据时给出错误并释放轨道', async () => {
  const w = setup();
  await w.send('start');
  w.recorders[0].onstop();
  await flush();
  assert.ok(w.sent.some((msg) => msg.type === 'error'));
  assert.ok(w.sent.every((msg) => msg.type !== 'finished'));
  assert.equal(w.tracks[0].stopped, true);
});
