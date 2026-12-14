import assert from 'node:assert/strict';
import { maskItems, maskText, redact, restoreText, findResidualSecrets } from '../lib/privacy.js';
import { test, summary } from './harness.mjs';

console.log('privacy');

test('邮箱与手机号被替换，且能还原', () => {
  const src = '联系 alice@example.com 或 13800138000。';
  const { text, map, count } = maskText(src);
  assert.equal(count, 2);
  assert.ok(!text.includes('alice@example.com'));
  assert.ok(!text.includes('13800138000'));
  assert.ok(text.includes('{{EMAIL_1}}'));
  assert.ok(/\{\{PHONE_\d+\}\}/.test(text));
  assert.equal(restoreText(text, map), src);
});

test('身份证优先于银行卡，不会被拆成两段', () => {
  const src = '身份证 110101199003071234 请核对';
  const { text, map } = maskText(src);
  assert.ok(text.includes('{{ID_1}}'));
  assert.equal(restoreText(text, map), src);
});

test('带空格的银行卡号被识别', () => {
  const src = '卡号 6222 0212 3456 7890';
  const { text, map } = maskText(src);
  assert.ok(text.includes('{{CARD_1}}'));
  assert.equal(restoreText(text, map), src);
});

test('sk- 开头密钥被识别', () => {
  const src = 'key=sk-abcdefghijklmnopqrstuvwxyz123456';
  const { text, map } = maskText(src);
  assert.ok(!text.includes('sk-abcdefghijklmnop'));
  assert.equal(restoreText(text, map), src);
});

test('password= 保留字段名，只遮值', () => {
  const { text, map } = maskText('password=abc12345&next=1');
  assert.ok(text.startsWith('password={{SECRET_1}}'));
  assert.ok(!text.includes('abc12345'));
  assert.equal(restoreText(text, map), 'password=abc12345&next=1');
});

test('普通文本不改动', () => {
  const src = '这是一段普通的说明文字，没有敏感信息。';
  const { text, count } = maskText(src);
  assert.equal(text, src);
  assert.equal(count, 0);
});

test('占位符被模型加空格也能还原', () => {
  const { map } = maskText('a@b.com');
  assert.equal(restoreText('mail: {{ EMAIL_1 }}', map), 'mail: a@b.com');
});

test('批量脱敏统计正确', () => {
  const { items, count } = maskItems([
    { id: 'a', text: 'a@b.com' },
    { id: 'b', text: 'no secrets here' },
    { id: 'c', text: '13800138000' }
  ]);
  assert.equal(count, 2);
  assert.equal(items.length, 3);
  assert.equal(items[0].map.size, 1);
});

test('错误信息脱敏不泄漏密钥', () => {
  const msg = redact('401 Unauthorized: Bearer sk-abcdefghijklmnopqrstuvwxyz?key=topsecret');
  assert.ok(!msg.includes('abcdefghijklmnop'));
  assert.ok(!msg.includes('topsecret'));
  assert.ok(msg.includes('***'));
  assert.ok(msg.length <= 300);
});

test('超长错误信息被截断', () => {
  assert.equal(redact('x'.repeat(1000)).length, 300);
});

/* ---- 新增规则：分隔符 / 前缀 / 全角 / 中文标签 / 座机 / 旧身份证 ---- */

test('带空格的手机号被整体掩码并还原', () => {
  const src = '手机 138 1234 5678 联系';
  const { text, map } = maskText(src);
  assert.ok(text.includes('{{PHONE_1}}'));
  assert.ok(!text.includes('138 1234 5678'));
  assert.equal(restoreText(text, map), src);
});

test('带 +86 前缀的手机号前缀保留、号码掩码并还原', () => {
  const src = '电话 +86 139-1234-5678';
  const { text, map } = maskText(src);
  assert.ok(text.startsWith('电话 +86 '));
  assert.ok(text.includes('{{PHONE_1}}'));
  assert.ok(!text.includes('139-1234-5678'));
  assert.equal(restoreText(text, map), src);
});

test('全角数字手机号被掩码并还原为原串', () => {
  const src = '手机 １３８１２３４５６７８';
  const { text, map } = maskText(src);
  assert.ok(text.includes('{{PHONE_1}}'));
  assert.ok(!text.includes('１３８１２３４５６７８'));
  assert.equal(restoreText(text, map), src);
});

test('全角正文非敏感部分逐字保留，不被转成半角', () => {
  const src = '编号 １２３４５ 邮箱 ａｌｉｃｅ＠ｅｘａｍｐｌｅ．ｃｏｍ 备注正常';
  const { text, map } = maskText(src);
  assert.ok(text.includes('１２３４５'));
  assert.ok(text.includes('{{EMAIL_1}}'));
  assert.equal(text, '编号 １２３４５ 邮箱 {{EMAIL_1}} 备注正常');
  assert.equal(restoreText(text, map), src);
});

test('中文标签密钥保留标签、只掩码值并还原', () => {
  const src = '密码：abcdef123456，请勿外泄';
  const { text, map } = maskText(src);
  assert.ok(text.startsWith('密码：{{SECRET_1}}'));
  assert.ok(!text.includes('abcdef123456'));
  assert.equal(restoreText(text, map), src);
});

test('中文标签短于 6 位的值不被掩码', () => {
  const src = '密钥：xxx';
  const { text, count } = maskText(src);
  assert.equal(count, 0);
  assert.equal(text, src);
});

test('座机号码被掩码并还原，普通日期不误伤', () => {
  const tel = '座机 0311-87654321 联系';
  const r1 = maskText(tel);
  assert.ok(r1.text.includes('{{TEL_1}}'));
  assert.equal(restoreText(r1.text, r1.map), tel);

  const date = '日期 2024-03-07 出发';
  const r2 = maskText(date);
  assert.equal(r2.count, 0);
  assert.equal(r2.text, date);
});

test('15 位旧身份证按 ID 掩码并还原', () => {
  const src = '旧证 130102800307123 存档';
  const { text, map } = maskText(src);
  assert.ok(text.includes('{{ID_1}}'));
  assert.ok(!text.includes('130102800307123'));
  assert.equal(restoreText(text, map), src);
});

test('18 位身份证不会被 CARD 抢先掩码', () => {
  const src = '身份证 110101199003071234';
  const { text, map } = maskText(src);
  assert.ok(text.includes('{{ID_1}}'));
  assert.ok(!/\{\{CARD_\d+\}\}/.test(text));
  assert.equal(restoreText(text, map), src);
});

test('16-19 位卡号（空格/连字符）被识别，20 位长数字不遮', () => {
  const spaced = '卡号 6222 0212 3456 7890';
  const r1 = maskText(spaced);
  assert.ok(r1.text.includes('{{CARD_1}}'));
  assert.equal(restoreText(r1.text, r1.map), spaced);

  const dashed = '卡号 4111-1111-1111-1111';
  const r2 = maskText(dashed);
  assert.ok(r2.text.includes('{{CARD_1}}'));
  assert.equal(restoreText(r2.text, r2.map), dashed);

  const long20 = '编号 62220212345678901234';
  const r3 = maskText(long20);
  assert.equal(r3.count, 0);
  assert.equal(r3.text, long20);
});

test('rk-/AKIA/ghp_/xoxb- 各类密钥被识别', () => {
  const cases = [
    'rk-abcdefghijklmnopqrstuvwx',
    'AKIAIOSFODNN7EXAMPLE',
    'ghp_abcdefghijklmnopqrstuv',
    'xoxb-1234567890123-abcdef'
  ];
  for (const src of cases) {
    const { text, map } = maskText(src);
    assert.ok(/\{\{KEY_\d+\}\}/.test(text), src);
    assert.ok(!text.includes(src));
    assert.equal(restoreText(text, map), src);
  }
});

test('token= / api_key= 赋值密钥被识别并保留字段名', () => {
  const src = 'token=tokentokentoken1; api_key=keykeykeykey1';
  const { text, map } = maskText(src);
  assert.ok(text.includes('token={{SECRET_1}}'));
  assert.ok(text.includes('api_key={{SECRET_2}}'));
  assert.equal(restoreText(text, map), src);
});

test('合法 IPv4 被掩码，越界段地址不被误掩', () => {
  const ok = '地址 192.168.1.1';
  const r1 = maskText(ok);
  assert.ok(r1.text.includes('{{IP_1}}'));
  assert.equal(restoreText(r1.text, r1.map), ok);

  const bad = '地址 999.999.999.999';
  const r2 = maskText(bad);
  assert.equal(r2.count, 0);
  assert.equal(r2.text, bad);
});

test('IPv4 与卡号相邻时分别遮盖，保留分隔符和原始字符', () => {
  const ip = '192.168.1.1';
  for (const card of ['6222-0212-3456-7890', '6222 0212 3456 7890', '4111111111111111', '4000000000000000000']) {
    for (const [src, expected] of [
      [`${ip} ${card}`, '{{IP_1}} {{CARD_2}}'],
      [`${card} ${ip}`, '{{CARD_1}} {{IP_2}}'],
      [`１０．０．０．１００-${card} ${ip}`, '{{IP_1}}-{{CARD_2}} {{IP_3}}']
    ]) {
      const { text, map } = maskText(src);
      assert.equal(text, expected, src);
      assert.equal(restoreText(text, map), src);
      assert.deepEqual(findResidualSecrets(text), []);
      assert.equal(findResidualSecrets(src).find(hit => hit.kind === 'CARD')?.sample, card);
    }
  }
});

test('IPv4 末段不能作为手机号前缀或其他号码的一部分', () => {
  for (const [src, expected] of [
    ['10.0.0.86 13800138000', '{{IP_1}} {{PHONE_2}}'],
    ['10.0.0.138 1234 5678', '{{IP_1}} 1234 5678'],
    ['192.168.1.1 0311-87654321', '{{IP_1}} {{TEL_2}}'],
    ['192.168.1.1 110101199003071234', '{{IP_1}} {{ID_2}}'],
    ['192.168.1.1 2024', '{{IP_1}} 2024'],
    ['192.168.1.1@example.org 密码：192.168.1.2', '{{EMAIL_1}} 密码：{{SECRET_2}}']
  ]) {
    const { text, map } = maskText(src);
    assert.equal(text, expected, src);
    assert.equal(restoreText(text, map), src);
    assert.deepEqual(findResidualSecrets(text), []);
  }
});

test('复查时检出残留的 IPv4，忽略越界地址和占位符', () => {
  assert.deepEqual(findResidualSecrets('地址 １９２．１６８．１．１ 或 999.999.999.999 或 {{IP_1}}'), [
    { kind: 'IP', sample: '１９２．１６８．１．１' }
  ]);
});

test('已有占位符不被二次掩码（伪造占位符原样保留）', () => {
  const src = '结果 {{EMAIL_1}} 与 {{PHONE_2}} 已替换';
  const { text, count } = maskText(src);
  assert.equal(count, 0);
  assert.equal(text, src);
});

/* ---- 残留检测 findResidualSecrets ---- */

test('maskItems 输出再过残留检测必须为空', () => {
  const batch = [
    { id: 'a', text: '联系 138 1234 5678 或 １３８１２３４５６７８' },
    { id: 'b', text: '密码：abcdef123456 密钥：abcdef123456' },
    { id: 'c', text: '座机 0311-87654321 旧证 130102800307123' },
    { id: 'd', text: '邮箱 alice@example.com 卡号 6222 0212 3456 7890' },
    { id: 'e', text: 'sk-abcdefghijklmnopqrstuvwxyz123456 110101199003071234' }
  ];
  const { items } = maskItems(batch);
  for (const item of items) {
    assert.deepEqual(findResidualSecrets(item.text), []);
  }
});

test('残留检测命中手机/邮箱/密钥/赋值密钥，样本截断到 20 字符', () => {
  const src = '联系 13800138000 或 a@b.com，sk-abcdefghijklmnopqrstuvwxyz123456，password=abc12345';
  const found = findResidualSecrets(src);
  const kinds = found.map((f) => f.kind);
  assert.ok(kinds.includes('EMAIL'));
  assert.ok(kinds.includes('PHONE'));
  assert.ok(kinds.includes('KEY'));
  assert.ok(kinds.includes('SECRET'));
  for (const f of found) assert.ok(f.sample.length <= 20);
  const key = found.find((f) => f.kind === 'KEY');
  assert.equal(key.sample, 'sk-abcdefghijklmnopq');
});

test('残留检测忽略占位符、普通年份与订单号', () => {
  assert.deepEqual(findResidualSecrets('{{EMAIL_1}} {{PHONE_2}}'), []);
  assert.deepEqual(findResidualSecrets('年份 2024 订单号 202412131234'), []);
  assert.deepEqual(findResidualSecrets(''), []);
  assert.deepEqual(findResidualSecrets(null), []);
});

test('相邻的身份证/手机号与卡号不会被合并漏遮', () => {
  const cases = [
    '110101199003071234 6222 0212 3456 7890',
    '13800138000 6222 0212 3456 7890',
    '130102800307123 0311-87654321'
  ];
  for (const src of cases) {
    const { text, map } = maskText(src);
    assert.deepEqual(findResidualSecrets(text), []);
    assert.equal(restoreText(text, map), src);
  }
});

test('多种规则交错时保留优先级、原文位置和全角前缀', () => {
  const src = '😉 {{EMAIL_1}} pwd=abc＠example.com | 13800138000 6222 0212 3456 7890 | ' +
    'token=sk-0123456789ab | a@b.co | 110101199003071234 | ＋８６ １３９ １２３４ ５６７８';
  const { text, map } = maskText(src);
  assert.equal(text, '😉 {{EMAIL_1}} pwd={{SECRET_1}} | {{PHONE_2}} {{CARD_3}} | ' +
    'token={{SECRET_4}} | {{EMAIL_5}} | {{ID_6}} | ＋８６ {{PHONE_7}}');
  assert.equal(restoreText(text, map), src);
  assert.deepEqual(findResidualSecrets(text), []);
  // 检查残留时先查邮箱和密钥，脱敏时则优先遮住整个赋值字段的值。
  assert.deepEqual(findResidualSecrets(src).map(hit => hit.kind),
    ['EMAIL', 'EMAIL', 'PHONE', 'PHONE', 'ID', 'CARD', 'KEY']);
});

test('ReDoS：5000 位数字与 2000 段重复串均在 50ms 内完成', () => {
  // 先做一次预热，剔除 JIT/冷启动开销，计时只衡量正则与匹配本身。
  maskText('warmup 13800138000 ' + '138 1234 '.repeat(50));
  findResidualSecrets('warmup 13800138000 ' + '138 1234 '.repeat(50));

  const digits = '1'.repeat(5000);
  const t0 = process.hrtime.bigint();
  maskText(digits);
  findResidualSecrets(digits);
  const t1 = process.hrtime.bigint();
  assert.ok(Number(t1 - t0) / 1e6 < 50, '5000 位数字超时');

  const segments = '138 1234 '.repeat(2000);
  const t2 = process.hrtime.bigint();
  maskText(segments);
  findResidualSecrets(segments);
  const t3 = process.hrtime.bigint();
  assert.ok(Number(t3 - t2) / 1e6 < 50, '2000 段重复串超时');
});

test('密集的 3000 个邮箱在 50ms 内完成脱敏和残留检查', () => {
  const src = 'a@b.co '.repeat(3000);
  const start = performance.now();
  const { text, map, count } = maskText(src);
  const findings = findResidualSecrets(src);
  const ms = performance.now() - start;
  assert.equal(count, 3000);
  assert.equal(findings.length, 3000);
  assert.equal(restoreText(text, map), src);
  assert.deepEqual(findResidualSecrets(text), []);
  assert.ok(ms < 50, `3000 个邮箱耗时 ${ms.toFixed(1)}ms`);
});

test('原始模板中的邮箱仍须脱敏和检查残留', () => {
  const source = 'Template {{demo@example.invalid}}';
  const masked = maskText(source);
  assert.equal(masked.count, 1);
  assert.ok(!masked.text.includes('demo@example.invalid'));
  assert.equal(findResidualSecrets(source)[0].kind, 'EMAIL');
  assert.equal(restoreText(masked.text, masked.map), source);
});
test('输入中的占位符不会与新生成的标记混淆', () => {
  for (const original of ['{{EMAIL_1}}', '{{ EMAIL_1 }}']) {
    const source = original + ' and demo@example.invalid';
    const masked = maskText(source);
    assert.equal(restoreText(masked.text, masked.map), source);
  }
});

summary('privacy-test');
