import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PROVIDERS, getProvider } from '../lib/providers.js';
import { normalizeSettings } from '../lib/settings.js';
import {
  classicTarget,
  isClassicProvider,
  splitText,
  translateClassic
} from '../lib/classic.js';

let passed = 0;
let failed = 0;

await test('长句分片不得拆断术语和行内编号', () => {
  for (const marker of ['{{TERM_12}}', '⟦12⟧']) {
    const text='a'.repeat(1598)+marker+' ends';
    const chunks=splitText(text,1600);
    assert.equal(chunks.join(''),text);
    assert.ok(chunks.every(chunk=>chunk.length<=1600));
    assert.ok(chunks.some(chunk=>chunk.includes(marker)));
  }
});

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error('    ' + ((error && error.message) || error).split('\n')[0]);
  }
}

function response(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data)
  };
}

function stubFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = original;
  };
}

console.log('classic');

await test('传统翻译只注册 Bing、腾讯、火山三个免 Key 渠道', () => {
  const classic = PROVIDERS.filter((provider) => provider.classic);
  assert.deepEqual(classic.map((provider) => provider.id), ['bing', 'tencent', 'volcengine']);
  for (const provider of classic) {
    assert.equal(provider.noKey, true, provider.id);
    assert.equal(provider.requiresKey, false, provider.id);
    assert.equal(provider.credentialMode, 'none', provider.id);
    assert.equal(isClassicProvider(provider.id), true, provider.id);
  }
  assert.equal(isClassicProvider('google'), false);
  assert.equal(isClassicProvider('mymemory'), false);
});

await test('传统提供商使用固定地址和标准模型', () => {
  const s = normalizeSettings({
    provider: 'bing',
    baseUrl: 'https://evil.example.com/v1',
    model: 'gpt-4o'
  });
  assert.equal(s.provider, 'bing');
  assert.equal(s.baseUrl, 'https://edge.microsoft.com/translate/translatetext');
  assert.equal(s.model, 'standard');
});

await test('旧传统提供商自动迁移到 Bing', () => {
  for (const provider of ['mymemory', 'google', 'baidu', 'youdao']) {
    const s = normalizeSettings({ provider, baseUrl: 'https://evil.example.com/v1' });
    assert.equal(s.provider, 'bing', provider);
    assert.equal(s.baseUrl, 'https://edge.microsoft.com/translate/translatetext');
  }
});

await test('目标语言映射', () => {
  assert.equal(classicTarget('bing', 'zh-CN'), 'zh-Hans');
  assert.equal(classicTarget('bing', 'zh-TW'), 'zh-Hant');
  assert.equal(classicTarget('tencent', 'zh-CN'), 'zh');
  assert.equal(classicTarget('tencent', 'ja'), 'jp');
  assert.equal(classicTarget('tencent', 'ko'), 'kr');
  assert.equal(classicTarget('volcengine', 'zh-CN'), 'zh');
  assert.equal(classicTarget('volcengine', 'zh-TW'), 'zh');
  assert.equal(classicTarget('volcengine', 'xx'), '');
});

await test('长文本切片不超过上限且保留原文', () => {
  const text = 'a'.repeat(35);
  const chunks = splitText(text, 10);
  assert.equal(chunks.join(''), text);
  assert.equal(chunks.every((chunk) => chunk.length <= 10), true);

  const sentence = 'Hello world. This is a second sentence.';
  const sentenceChunks = splitText(sentence, 18);
  assert.equal(sentenceChunks.join(''), sentence);
  assert.equal(sentenceChunks.every((chunk) => chunk.length <= 18), true);
});

await test('Bing 批量请求与响应解析', async () => {
  const provider = getProvider('bing');
  let captured = null;
  const restore = stubFetch(async (url, init) => {
    captured = { url: String(url), body: JSON.parse(init.body), init };
    return response([
      { translations: [{ text: '你好，世界' }] },
      { translations: [{ text: '第二段' }] }
    ]);
  });
  try {
    const result = await translateClassic({
      provider,
      items: [
        { id: '1', text: 'Hello world' },
        { id: '2', text: 'Second' }
      ],
      targetLang: 'zh-CN'
    });
    assert.ok(captured.url.includes('to=zh-Hans'));
    assert.ok(captured.url.includes('isEnterpriseClient=false'));
    assert.deepEqual(captured.body, ['Hello world', 'Second']);
    assert.deepEqual(result.items.map((item) => item.text), ['你好，世界', '第二段']);
    assert.equal(result.requests, 1);
    assert.equal(result.meta.providerId, 'bing');
    assert.equal(result.meta.host, 'edge.microsoft.com');
  } finally {
    restore();
  }
});

await test('Bing 超长段落自动切片并重新拼接', async () => {
  const provider = getProvider('bing');
  const text = 'a'.repeat(1596) + '{{TERM_1}}' + 'b'.repeat(94);
  const charged = [];
  let calls = 0;
  const restore = stubFetch(async (url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    assert.equal(body.length, 1);
    assert.ok(body[0].length <= 1600);
    return response([{ translations: [{ text: `译${calls}` }] }]);
  });
  try {
    const result = await translateClassic({
      provider,
      items: [{ id: '1', text, sourceChars:1713 }],
      beforeSend: chars => charged.push(chars),
      targetLang: 'zh-CN'
    });
    assert.equal(calls, 2);
    assert.equal(charged.reduce((sum,n)=>sum+n,0),1713);
    assert.equal(result.chars,1713);
    assert.equal(result.requests, 2);
    assert.equal(result.items[0].text, '译1\n译2');
  } finally {
    restore();
  }
});

await test('分片间失效的段落不再发出，保留同批其余项且不回填残片', async () => {
  const sent = [];
  const restore = stubFetch(async (_, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    return response(body.map(()=>({translations:[{text:'译文'}]})));
  });
  try {
    const result = await translateClassic({
      provider:getProvider('bing'), targetLang:'zh-CN',
      items:[{id:'a',text:'a'.repeat(1650)},{id:'b',text:'Keep this'}],
      beforeSend:(_,ids=[])=>sent.length && ids.includes('a') ? new Set(['a']) : null
    });
    assert.deepEqual(sent,[['a'.repeat(1600)],['Keep this']]);
    assert.deepEqual(result.items,[{id:'b',text:'译文'}]);
    assert.equal(result.chars,1609);
  } finally {
    restore();
  }
});

await test('取消中止在途切片，不再读取响应、记录交换或执行后续请求', async () => {
  for (const id of ['bing', 'tencent', 'volcengine']) {
    const controller = new AbortController();
    let calls = 0;
    let reads = 0;
    let logged = 0;
    const restore = stubFetch(async (_url, init) => {
      calls += 1;
      controller.abort();
      assert.equal(init.signal.aborted, true);
      return { ok: true, text: async () => { reads += 1; return '{}'; } };
    });
    try {
      await assert.rejects(
        translateClassic({
          provider: getProvider(id), signal: controller.signal, allowUrlText: true,
          items: [{ id: '1', text: 'a'.repeat(5000) }],
          targetLang: 'zh-CN', onExchange: () => { logged += 1; }
        }),
        { name: 'AbortError' }
      );
      assert.equal(calls, 1);
      assert.equal(reads, 0);
      assert.equal(logged, 0);
    } finally {
      restore();
    }
  }
});

await test('串行队列里已取消的请求不发出，后续有效请求继续', async () => {
  const controller = new AbortController();
  const pending = { provider: getProvider('bing'), items: [{ id: '1', text: 'Test' }], targetLang: 'zh-CN' };
  let calls = 0;
  const restore = stubFetch(async () => {
    calls += 1;
    controller.abort();
    return response([{ translations: [{ text: '测试' }] }]);
  });
  try {
    const active = translateClassic(pending);
    const cancelled = translateClassic({ ...pending, signal: controller.signal });
    const after = translateClassic(pending);
    await active;
    await assert.rejects(cancelled, { name: 'AbortError' });
    assert.equal((await after).items[0].text, '测试');
    assert.equal(calls, 2);
  } finally {
    restore();
  }
});

await test('Bing 返回数量不一致时报错', async () => {
  const provider = getProvider('bing');
  const restore = stubFetch(async () => response([{ translations: [{ text: '只有一条' }] }]));
  try {
    await assert.rejects(
      translateClassic({
        provider,
        items: [
          { id: '1', text: 'one' },
          { id: '2', text: 'two' }
        ],
        targetLang: 'zh-CN'
      }),
      /数量与请求不一致/
    );
  } finally {
    restore();
  }
});

await test('腾讯逐段请求、参数与响应解析', async () => {
  const provider = getProvider('tencent');
  const captured = [];
  const inits = [];
  const restore = stubFetch(async (url, init) => {
    const parsed = new URL(String(url));
    captured.push(parsed);
    inits.push(init);
    return response({ errCode: 0, targetText: `译:${parsed.searchParams.get('sourceText')}` });
  });
  try {
    const result = await translateClassic({
      provider,
      items: [
        { id: '1', text: 'one' },
        { id: '2', text: 'two' }
      ],
      targetLang: 'zh-CN',
      allowUrlText: true
    });
    assert.equal(captured.length, 2);
    assert.equal(captured[0].searchParams.get('source'), 'auto');
    assert.equal(captured[0].searchParams.get('target'), 'zh');
    assert.equal(captured[0].searchParams.get('platform'), 'WeChat_APP');
    assert.equal(inits[0].referrerPolicy, 'no-referrer');
    assert.equal(inits[0].credentials, 'omit');
    assert.deepEqual(result.items.map((item) => item.text), ['译:one', '译:two']);
    assert.equal(result.requests, 2);
    assert.equal(result.meta.host, 'wxapp.translator.qq.com');
  } finally {
    restore();
  }
});

await test('传统渠道回调提供完整 URL（含正文参数）与完整响应体', async () => {
  const provider = getProvider('tencent');
  const exchanges = [];
  const restore = stubFetch(async () =>
    response({ errCode: 0, targetText: '完整响应' })
  );
  try {
    await translateClassic({
      provider,
      items: [{ id: '1', text: '完整原文' }],
      targetLang: 'zh-CN',
      allowUrlText: true,
      onExchange: (exchange) => exchanges.push(exchange)
    });
    assert.equal(exchanges.length, 1);
    assert.equal(exchanges[0].request.method, 'GET');
    assert.match(exchanges[0].request.url, /sourceText=%E5%AE%8C%E6%95%B4%E5%8E%9F%E6%96%87/);
    assert.equal(exchanges[0].response.status, 200);
    assert.match(exchanges[0].response.body, /完整响应/);
    assert.equal(exchanges[0].response.body, JSON.stringify({ errCode: 0, targetText: '完整响应' }));
  } finally {
    restore();
  }
});

await test('腾讯未获显式允许时不发任何请求', async () => {
  const provider = getProvider('tencent');
  let calls = 0;
  const restore = stubFetch(async () => {
    calls += 1;
    return response({ errCode: 0, targetText: 'x' });
  });
  try {
    await assert.rejects(
      translateClassic({
        provider,
        items: [{ id: '1', text: 'Hello' }],
        targetLang: 'zh-CN'
      }),
      /未获显式允许/
    );
    assert.equal(calls, 0);
  } finally {
    restore();
  }
});

await test('腾讯错误码转成可读错误', async () => {
  const provider = getProvider('tencent');
  const restore = stubFetch(async () => response({ errCode: 1001, errMsg: '请求失败' }));
  try {
    await assert.rejects(
      translateClassic({
        provider,
        items: [{ id: '1', text: 'Hello' }],
        targetLang: 'zh-CN',
        allowUrlText: true
      }),
      /腾讯翻译失败/
    );
  } finally {
    restore();
  }
});

await test('火山逐段请求、参数与响应解析', async () => {
  const provider = getProvider('volcengine');
  const captured = [];
  const restore = stubFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    captured.push({ url: String(url), body });
    return response({
      translation: `译:${body.text}`,
      base_resp: { status_code: 0, status_message: '' }
    });
  });
  try {
    const result = await translateClassic({
      provider,
      items: [
        { id: '1', text: 'one' },
        { id: '2', text: 'two' }
      ],
      targetLang: 'zh-CN'
    });
    assert.equal(captured.length, 2);
    assert.equal(captured[0].body.source_language, 'auto');
    assert.equal(captured[0].body.target_language, 'zh');
    assert.deepEqual(result.items.map((item) => item.text), ['译:one', '译:two']);
    assert.equal(result.requests, 2);
    assert.equal(result.meta.host, 'translate.volcengine.com');
  } finally {
    restore();
  }
});

await test('火山状态码非 0 时报错', async () => {
  const provider = getProvider('volcengine');
  const restore = stubFetch(async () =>
    response({ translation: '', base_resp: { status_code: 100, status_message: '限流' } })
  );
  try {
    await assert.rejects(
      translateClassic({
        provider,
        items: [{ id: '1', text: 'Hello' }],
        targetLang: 'zh-CN'
      }),
      /火山翻译失败/
    );
  } finally {
    restore();
  }
});

await test('空段落不发请求', async () => {
  const provider = getProvider('bing');
  let calls = 0;
  const restore = stubFetch(async () => {
    calls += 1;
    return response([]);
  });
  try {
    const result = await translateClassic({
      provider,
      items: [{ id: '1', text: '   ' }],
      targetLang: 'zh-CN'
    });
    assert.equal(calls, 0);
    assert.equal(result.requests, 0);
    assert.equal(result.items[0].text, '');
  } finally {
    restore();
  }
});

await test('未知传统提供商直接报错', async () => {
  await assert.rejects(
    translateClassic({
      provider: { id: 'mymemory', label: '旧渠道', baseUrl: 'https://example.com' },
      items: [{ id: '1', text: 'Hello' }],
      targetLang: 'zh-CN'
    }),
    /未知的传统翻译提供商/
  );
});

await test('manifest 声明三个免 Key 接口的 host 权限', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  for (const host of [
    'https://edge.microsoft.com/*',
    'https://wxapp.translator.qq.com/*',
    'https://translate.volcengine.com/*'
  ]) {
    assert.equal(manifest.host_permissions.includes(host), true, host);
  }
  for (const oldHost of [
    'https://api.mymemory.translated.net/*',
    'https://translation.googleapis.com/*',
    'https://fanyi-api.baidu.com/*',
    'https://openapi.youdao.com/*'
  ]) {
    assert.equal(manifest.host_permissions.includes(oldHost), false, oldHost);
  }
});

console.log(`classic-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
