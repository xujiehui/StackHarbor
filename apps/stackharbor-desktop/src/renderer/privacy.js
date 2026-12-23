'use strict';

function redactSecrets(value) {
  return String(value ?? '')
    .replace(/((?:set-cookie|cookie|authorization)\s*:\s*)[^\r\n]+/gi, '$1[已隐藏]')
    .replace(/((?:[\w-]*(?:token|secret|password|api[_-]?key)|authorization)["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s"'&,;]+/gi, '$1[已隐藏]')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{12,}/g, '[已隐藏]')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[已隐藏]@');
}

function redactReport(value) {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactReport);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([field, content]) => [field, redactReport(content)]));
}

function formatCliLog(value) {
  const costFields = ['total_cost_usd', 'cost_usd', 'costUsd', 'costUSD', 'costUnknown', 'reviewCostUsd'];
  return String(value ?? '').split(/\r?\n/).map(line => {
    if (/^(?:Claude Code 报告费用|交叉审查费用)/.test(line)) return '';
    if (!line.trimStart().startsWith('{')) return line.replace(/(\[Read\/Edit\][^\r\n]*) \(\$\d+(?:\.\d+)?\)$/, '$1');
    try {
      return JSON.stringify(JSON.parse(line, (field, content) => costFields.includes(field) ? undefined : content));
    } catch {
      // 历史日志可能已截断，仍清除完整可识别的 CLI 统计字段。
      const fieldPattern = `"(?:${costFields.join('|')})"\\s*:\\s*(?:-?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?|null|true|false)`;
      return line.replace(new RegExp(`,\\s*${fieldPattern}(?=\\s*[,}]|$)`, 'gi'), '')
        .replace(new RegExp(`(\\{\\s*)${fieldPattern}\\s*,?`, 'gi'), '$1');
    }
  }).filter(Boolean).join('\n');
}

if (typeof module !== 'undefined') module.exports = { redactSecrets, redactReport, formatCliLog };
