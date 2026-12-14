/* 网页端先检查还原后的原文，后台用同一套规则检查编号原文和译文。 */
(() => {
  'use strict';
  const IP_RULE = { kind: 'IP', re: /(?<!\d)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?!\d)/gd, validate: isValidIP };

  /* 先匹配的规则优先。指定 maskGroup 时只替换对应分组，保留标签或前缀。 */
  const RULES = [
    {
      kind: 'SECRET',
      re: /\b(password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*["']?([^\s"'&<>]{6,})/gid,
      maskGroup: 2,
      keepPrefix: 1
    },
    {
      kind: 'SECRET',
      re: /(密码|口令|密钥|秘钥|私钥|令牌)\s*[:：=]\s*["']?([^\s"'，。；;]{6,})/gd,
      maskGroup: 2,
      keepPrefix: 1
    },
    {
      kind: 'KEY',
      re: /\b(?:sk|rk)-[A-Za-z0-9_-]{12,}\b|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gd
    },
    { kind: 'EMAIL', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gd },
    { kind: 'ID', re: /(?<!\d)\d{17}[\dXx](?!\d)/gd },
    { kind: 'ID', re: /(?<!\d)\d{6}\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}(?!\d)/gd },
    {
      kind: 'PHONE',
      re: /(?<!\d)(\+?86[ -]?|86[ -]?)?(1[3-9]\d(?:[ -]{0,2}\d){8})(?!\d)/gd,
      maskGroup: 2,
      keepPrefix: 1
    },
    { kind: 'CARD', re: /(?<!\d)\d(?:[ -]?\d){15,18}(?!\d)/gd },
    { kind: 'TEL', re: /(?<!\d)0\d{2,3}[- ]?\d{7,8}(?!\d)/gd },
    IP_RULE
  ];

  /* 发送前复查容易识别的敏感字段，仍有命中则中止请求。 */
  const RESIDUAL_RULES = [
    { kind: 'EMAIL', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gd },
    { kind: 'PHONE', re: /(?<!\d)(\+?86[ -]?|86[ -]?)?(1[3-9]\d(?:[ -]{0,2}\d){8})(?!\d)/gd },
    { kind: 'ID', re: /(?<!\d)\d{17}[\dXx](?!\d)/gd },
    { kind: 'ID', re: /(?<!\d)\d{6}\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}(?!\d)/gd },
    { kind: 'CARD', re: /(?<!\d)\d(?:[ -]?\d){14,18}(?!\d)/gd },
    { kind: 'KEY', re: /\b(?:sk|rk)-[A-Za-z0-9_-]{12,}\b|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gd },
    { kind: 'SECRET', re: /\b(password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*["']?([^\s"'&<>]{6,})/gid },
    { kind: 'SECRET', re: /(密码|口令|密钥|秘钥|私钥|令牌)\s*[:：=]\s*["']?([^\s"'，。；;]{6,})/gd },
    IP_RULE
  ];

  function isValidIP(match) {
    const parts = match.split('.');
    if (parts.length !== 4) return false;
    return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
  }

  // 只在匹配时转换全角字符。对应 ASCII 码点相差 0xFEE0，原文位置不变。
  function normalizeShadow(input) {
    return input.replace(/[０-９Ａ-Ｚａ-ｚ＠＋－：＿．]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  }

  // 每条规则从左往右匹配。按优先级检查前面的规则，跳过已扫描的区间。
  function overlapSpan(start, end, groups) {
    for (const group of groups) {
      const spans = group.spans;
      while (group.next < spans.length && spans[group.next].fullEnd <= start) group.next++;
      const hit = spans[group.next];
      if (hit && hit.fullStart < end) return hit;
    }
  }

  function collectMatches(shadow, rules) {
    const groups = [];
    const accepted = [];
    // 电话和卡号允许空格或连字符。用等长标记隔开 IP，避免把首尾数字并入相邻号码。
    const numbers = shadow.includes('.') ? shadow.replace(IP_RULE.re,
      ip => isValidIP(ip) ? '#'.repeat(ip.length) : ip) : shadow;

    for (const rule of rules) {
      const spans = [];
      for (const group of groups) group.next = 0;
      const re = rule.re;
      const input = ['PHONE', 'TEL', 'CARD'].includes(rule.kind) ? numbers : shadow;
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(input))) {
        const match = m[0];
        if (!match || (rule.validate && !rule.validate(match))) continue;
        const fullStart = m.index;
        const fullEnd = m.index + match.length;
        const hit = overlapSpan(fullStart, fullEnd, groups);
        if (hit) {
          // 从重叠区间末尾重扫，避免漏掉相邻的短号码。
          re.lastIndex = hit.fullEnd;
          continue;
        }

        let maskStart = fullStart;
        let maskEnd = fullEnd;
        if (rule.maskGroup) {
          const g = m[rule.maskGroup];
          const range = m.indices && m.indices[rule.maskGroup];
          if (!g || !range) continue;
          maskStart = range[0];
          maskEnd = range[1];
        }

        const span = { kind: rule.kind, maskStart, maskEnd, fullStart, fullEnd };
        spans.push(span);
        accepted.push(span);
      }
      if (spans.length) groups.push({ spans, next: 0 });
    }

    return accepted;
  }

  globalThis.byokSensitiveMatches = (source,residual = false) => {
    if (!residual) return collectMatches(normalizeShadow(source),RULES);
    // 仅跳过格式匹配的占位符，其他模板内容仍需检测。
    const shadow = normalizeShadow(source).replace(/\{\{(?:EMAIL|SECRET|KEY|PHONE|CARD|IP|ID|TEL)_\d+\}\}/g,
      marker => ' '.repeat(marker.length));
    return collectMatches(shadow, RESIDUAL_RULES);
  };
})();
