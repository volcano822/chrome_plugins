/* 用本地页面和模拟后台验证显示偏好，不发起翻译。 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { PROVIDERS, getProvider } from '../lib/providers.js';
import { normalizeSettings } from '../lib/settings.js';
import { withBrowser } from './ui-browser.mjs';

function install(state) {
  window.patches = [];
  window.choose = (name, value) => document.querySelector('input[name="'+name+'"][value="'+value+'"]').click();
  window.chrome ||= {};
  const listeners = [];
  window.changed = changes => listeners.forEach(fn => fn(changes));
  chrome.storage = { local: { onChanged: { addListener(fn) { listeners.push(fn); } } } };
  chrome.runtime = {
    getManifest: () => ({version: '1.0.0'}),
    sendMessage(message, cb) {
      if (message.type === 'byok:get-glossary') return cb({ ok:true, glossary:{revision:'',enabled:true,entries:[]} });
      if (message.type === 'byok:save-settings') {
        patches.push(message.patch);
        if (window.rejectSave) return cb({ ok: false, error: '保存失败' });
        Object.assign(state.settings, message.patch);
        if (window.delaySave) {
          const snapshot = structuredClone(state);
          window.finish = () => cb(snapshot);
          return;
        }
      } else if (message.type !== 'byok:get-state') {
        throw Error(message.type);
      }
      cb(structuredClone(state));
    }
  };
}

await withBrowser('style-ui-test', async ({ send, handlers, evaluate, until }) => {
  const origin = 'https://style-test.invalid';
  handlers.set('Fetch.requestPaused', ({ requestId, request }) => {
    const url = new URL(request.url);
    const match = /^\/(?:lib\/)?[\w-]+\.(html|css|js)$/.exec(url.pathname);
    const file = new URL('..' + url.pathname, import.meta.url);
    const ok = url.origin === origin && match && existsSync(file);
    const mime = { html: 'text/html', css: 'text/css', js: 'text/javascript' };
    void send('Fetch.fulfillRequest', {
      requestId, responseCode: ok ? 200 : 404,
      responseHeaders: [{ name: 'Content-Type', value: (ok ? mime[match[1]] : 'text/plain') + '; charset=utf-8' }],
      body: ok ? readFileSync(file).toString('base64') : ''
    });
  });
  const state = {
    ok: true, settings: normalizeSettings({ provider: 'deepseek', translationScale: 115 }),
    provider: getProvider('deepseek'), providers: PROVIDERS, rules: {}, keys: { hasKey: false }
  };
  await send('Page.enable');
  await send('Fetch.enable');
  const theme = value => send('Emulation.setEmulatedMedia', { features: [
    { name: 'prefers-color-scheme', value },
    { name: 'prefers-reduced-motion', value: 'no-preference' }
  ] });
  await theme('light');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + install + ')(' + JSON.stringify(state) + ')' });
  await send('Page.navigate', {url: origin + '/options.html#preferences'});
  await until("document.querySelector('#provider')?.value === 'deepseek' && document.readyState === 'complete'");
  assert.equal(await evaluate("document.querySelectorAll('#preferences input[type=radio]').length"), 8);
  await evaluate(`
    window.sample = document.querySelector('#stylePreview .byok-tr-wrapper');
    window.original = document.querySelector('#stylePreview [lang=en]');
    window.css = getComputedStyle(sample);
    window.source = getComputedStyle(original);
    window.zoom = () => Math.round(100 * parseFloat(css.fontSize) / parseFloat(source.fontSize));
    window.selected = name => document.querySelector('input[name="' + name + '"]:checked').value;
  `);
  assert.deepEqual(await evaluate("[selected('translationStyle'), selected('translationScale'), css.borderInlineStartWidth, zoom()]"),
    ['line', '115', '2px', 115]);

  // 接口地址尚未填完，预览在保存回调前就应改变。
  await evaluate(`
    window.endpoint = document.querySelector('#baseUrl');
    endpoint.value = 'https://';
    endpoint.dispatchEvent(new Event('input'));
    window.delaySave = true;
    choose('translationStyle','underline');
  `);
  assert.deepEqual(await evaluate('[css.borderInlineStartWidth, css.textDecorationLine, source.textDecorationLine]'),
    ['0px', 'underline', 'none']);
  await evaluate("window.delaySave = false; finish(); choose('translationScale',130)");
  assert.deepEqual(await evaluate('patches'), [{ translationStyle: 'underline' }, { translationScale: 130 }]);
  assert.equal(await evaluate('zoom()'), 130);
  await until("endpoint.classList.contains('invalid')");
  assert.equal(await evaluate('patches.length'), 2);

  // 接口配置未完成时仍可单独关闭跳过选项，保存失败不应改变实际偏好。
  assert.equal(await evaluate("document.querySelector('#skipTargetLanguage')?.checked"), true);
  await evaluate("window.skip = document.querySelector('#skipTargetLanguage'); skip.click()");
  assert.deepEqual(await evaluate("patches.at(-1)"), { skipTargetLanguage: false });
  await evaluate("window.rejectSave = true; skip.click()");
  await until("!skip.disabled && !skip.checked && document.querySelector('#preferences').innerText.includes('保存失败')");
  await evaluate("changed({'byok.settings': {oldValue:{skipTargetLanguage:false}, newValue:{skipTargetLanguage:true}}})");
  assert.deepEqual(await evaluate("[skip.checked,endpoint.value]"), [true, 'https://']);

  await evaluate("window.rejectSave = true; choose('translationStyle','plain')");
  await until("document.querySelector('#styleResult')?.textContent.includes('保存失败')");
  assert.equal(await evaluate("selected('translationStyle')"), 'underline');
  assert.equal(await evaluate('css.textDecorationLine'), 'underline');

  await send('Emulation.setDeviceMetricsOverride', {width: 320, height: 740, deviceScaleFactor: 1, mobile: false});
  await theme('dark');
  await evaluate("window.rejectSave = false; choose('translationStyle','highlight')");
  assert.notEqual(await evaluate('css.backgroundColor'), 'rgba(0, 0, 0, 0)');
  assert.equal(await evaluate('source.backgroundColor'), 'rgba(0, 0, 0, 0)');
  assert.ok(await evaluate("document.querySelector('#preferences').scrollWidth <= document.querySelector('#preferences').clientWidth"));

  await evaluate(`
    changed({'byok.settings': { oldValue: { translationStyle: 'highlight', translationScale: 130 },
      newValue: { translationStyle: 'plain', translationScale: 85 } }});
  `);
  assert.deepEqual(await evaluate("[css.backgroundColor, css.textDecorationLine, zoom(), endpoint.value]"),
    ['rgba(0, 0, 0, 0)', 'none', 85, 'https://']);
  await evaluate(`
    document.querySelector('#mode').value = 'hover';
    document.querySelector('#mode').dispatchEvent(new Event('change'));
  `);
  assert.deepEqual(await evaluate('patches.at(-1)'), { mode: 'hover' }, '接口尚未填完时，仍可单独保存显示方式');

  // 网页和预览共用样式。悬停展开后，长单词应在窄屏内换行。
  await evaluate(`
    document.documentElement.dataset.byokMode = 'hover';
    sample.classList.add('byok-in-cell');
    sample.textContent = '译文' + 'X'.repeat(200);
    choose('translationStyle', 'highlight');
    choose('translationScale', 130);
  `);
  assert.equal(await evaluate("css.display"), 'none');
  await evaluate("sample.classList.add('byok-hover-open')");
  assert.deepEqual(await evaluate("[css.display, zoom(), sample.scrollWidth <= sample.clientWidth]"), ['block', 130, true]);
  await evaluate("document.documentElement.dataset.byokMode = 'translation'");
  assert.deepEqual(await evaluate("[zoom(), sample.scrollWidth <= sample.clientWidth, original.offsetWidth > 0]"), [130, true, true]);
  await evaluate("sample.className = 'byok-tr-wrapper byok-in-link'; choose('translationScale', 100)");
  assert.equal(await evaluate('zoom()'), 100);
  assert.ok(await evaluate("css.display === 'inline' && parseFloat(css.marginInlineStart) > 0"),
    '仅译文下保留链接原文，行内译文与原文之间须留出间距');
  await evaluate("document.documentElement.dataset.byokMode = 'hover'");
  assert.equal(await evaluate('css.display'), 'none');
  await evaluate("sample.classList.add('byok-hover-open')");
  assert.equal(await evaluate('css.display'), 'inline');
  await evaluate("document.documentElement.dataset.byokMode = 'bilingual'; choose('translationStyle', 'underline')");
  assert.deepEqual(await evaluate("[css.display, css.textDecorationLine]"), ['inline', 'underline']);
  // 本页样式已落盘，后台仍在通知标签页时，用户可能又从弹窗切换了样式。
  await evaluate(`
    window.delaySave = true;
    choose('translationStyle', 'plain');
    changed({'byok.settings': {oldValue:{translationStyle:'underline'}, newValue:{translationStyle:'plain'}}});
    changed({'byok.settings': {oldValue:{translationStyle:'plain'}, newValue:{translationStyle:'line'}}});
    finish();
  `);
  assert.equal(await evaluate("selected('translationStyle')"), 'line');
  console.log('style-ui-test: passed');
});
