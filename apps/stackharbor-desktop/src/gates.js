'use strict';

function configureGates(configured, verifyCommand) {
  if (configured != null && !Array.isArray(configured)) throw new Error('门禁配置格式错误');
  const stages = configured?.length ? configured : verifyCommand ? [{ command: verifyCommand }] : [];
  if (stages.length > 20) throw new Error('最多配置 20 个门禁');
  const gates = stages.map((stage, index) => {
    const { command, required = true, timeoutSec = 600, retries = 0, repair = 'ai' } = stage || {};
    if (typeof command !== 'string' || !command.trim() || typeof required !== 'boolean' ||
        !Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600 ||
        !Number.isInteger(retries) || retries < 0 || retries > 3 || !['ai', 'manual'].includes(repair)) {
      throw new Error(`第 ${index + 1} 项门禁配置无效`);
    }
    const name = String(stage.name || '').trim() || (configured?.length ? `阶段 ${index + 1}` : '独立门禁');
    return { name, command, required, timeoutSec, retries, repair };
  });
  if (gates.length && !gates.some(gate => gate.required)) throw new Error('至少需要一个必选门禁');
  return gates;
}

function classifyComparison(before, after) {
  if (!before || before.status === 'unknown' || after.status === 'unknown') return 'unknown';
  if (before.passed) return after.passed ? 'clean' : 'new';
  if (after.passed) return 'fixed';
  // 不把诊断内容变化（路径、时间戳或多个错误混杂）推断为新增错误。
  return before.code === after.code && before.output === after.output ? 'existing' : 'unknown';
}

async function executeStages({ gates, baseline, run, deadline, emit, execute, validate, results }) {
  const comparing = Array.isArray(baseline);
  const phase = baseline === null ? 'baseline' : 'verify';
  for (const [index, gate] of gates.entries()) {
    const { name, required, repair } = gate;
    const result = { name, required, repair, phase, attempts: 0, passed: false, status: 'unknown', output: '' };
    if (comparing) Object.assign(result, { baseline: baseline[index], comparison: 'unknown' });
    results.push(result);
    while (!run.canceled && result.attempts <= gate.retries && Date.now() < deadline) {
      emit(`${phase}_started`, `${phase === 'baseline' ? '基线' : '执行'} ${name}：${gate.command}`);
      if (run.canceled) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      result.attempts++;
      const response = await execute(gate.command, Math.min(remaining, gate.timeoutSec * 1000), phase);
      const { code, timedOut, signal } = response;
      const output = `${response.stdout}\n${response.stderr}`.trim();
      const uncertain = run.canceled || timedOut || signal || Date.now() >= deadline || code >= 124 ||
        (code !== 0 && (!output || output.length > 16384));
      Object.assign(result, { code, timedOut, output: output.slice(-16384), passed: false, status: 'unknown' });
      if (run.canceled) break;
      validate();
      if (!uncertain) {
        result.passed = code === 0;
        result.status = result.passed ? 'passed' : 'failed';
      }
      if (result.passed) break;
    }
    if (comparing) result.comparison = classifyComparison(result.baseline, result);
    emit(`${phase}_finished`, `${name}：${result.passed ? '通过' : result.status === 'failed' ? '失败' : '未知'}`);
    if (run.canceled) break;
  }
}

module.exports = { configureGates, executeStages, classifyComparison };
