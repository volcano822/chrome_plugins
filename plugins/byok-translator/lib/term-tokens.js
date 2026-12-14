/* 后台与网页隔离脚本共用。重复注入时保留同一份还原逻辑。 */
(() => {
  'use strict';
  if (globalThis.byokRestoreTerms) return;

  globalThis.byokRestoreTerms = (value, terms) => {
    if (!terms?.length) return value;
    if (typeof value !== 'string') return null;
    const targets = new Map(terms);
    const seen = new Set();
    let duplicate = false;
    // 只替换本段生成的标记，原文已有的标记保持原样。一次替换，避免重扫插入的译文。
    const token = /\{\s*\{\s*t\s*e\s*r\s*m\s*_\s*(\d+(?:\s+\d+)*)\s*\}\s*\}/gi;
    const result = value.replace(token, (raw, number) => {
      const marker = '{{TERM_' + number.replace(/\s+/g, '') + '}}';
      if (!targets.has(marker)) return raw;
      if (seen.has(marker)) duplicate = true;
      seen.add(marker);
      return targets.get(marker);
    });
    return !duplicate && seen.size === terms.length ? result : null;
  };

  globalThis.byokTermChunkEnd = (text, start, limit) => {
    const end = Math.min(start + limit, text.length);
    if (end === text.length) return end;
    const open = Math.max(text.lastIndexOf('{{TERM_', end - 1), text.lastIndexOf('⟦', end - 1));
    if (open < start) return end;
    const token = /^(?:\{\{TERM_\d+\}\}|⟦\d+⟧)/.exec(text.slice(open));
    if (!token || open + token[0].length <= end) return end;
    return open === start ? open + token[0].length : open;
  };
})();
