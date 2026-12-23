'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { NightShiftDesktopEngine } = require('../src/engine');
const { configureGates, executeStages } = require('../src/gates');

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-gates-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoPath = path.join(root, 'repo');
  fs.mkdirSync(repoPath);
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('commit', '-qm', 'base', '--allow-empty');
  const engine = new NightShiftDesktopEngine(root);
  const prompts = [];
  const spawn = engine._spawnWithTimeout.bind(engine);
  engine._spawnWithTimeout = async (command, args, cwd, run, timeout, phase) => {
    if (phase !== 'agent') return spawn(command, args, cwd, run, timeout, phase);
    prompts.push(args.at(-1));
    fs.writeFileSync(path.join(cwd, 'result'), prompts.length === 1 ? 'broken' : 'fixed');
    return { code: 0, stdout: 'test', stderr: '', costUsd: 0, sessionId: 'test-session' };
  };
  const run = gates => engine.runLocalTask({ id: 'test', title: '任务', retries: 2 }, {
    repoPath, gates, baselineEnabled: true, developmentRules: '遵循项目规范',
  });
  return { run, git, prompts };
}

test('按顺序重试命令、应用超时并拒绝全可选或空命令', async () => {
  assert.throws(() => configureGates([{ command: 'true', required: false }]));
  assert.throws(() => configureGates([{ command: ' ' }], 'true'));
  const gates = configureGates([{ command: 'first', retries: 1, timeoutSec: 2 }, { command: 'last' }]);
  const calls = [];
  const results = [];
  await executeStages({ gates, results, deadline: Date.now() + 60000, run: {}, emit() {}, validate() {},
    execute(command, timeout) {
      calls.push(command);
      if (command === 'first') assert.equal(timeout, 2000);
      return { code: calls.length === 1 ? 124 : 0, timedOut: calls.length === 1, stdout: '', stderr: '' };
    },
  });
  assert.deepEqual(calls, ['first', 'first', 'last']);
  assert.equal(results[0].attempts, 2);
});

test('基线修改文件或无诊断失败均禁止启动 AI，清理独立工作区', async context => {
  const { run, git, prompts } = fixture(context);
  for (const command of ['touch pollution', 'exit 1']) {
    const result = await run([{ command }]);
    assert.equal(result.status, 'needs_human');
    assert.equal(result.gateResults[0].status, 'unknown');
    assert.equal(fs.existsSync(path.join(result.worktreePath, 'pollution')), false);
    assert.doesNotMatch(git('worktree', 'list'), /baseline-/);
  }
  assert.equal(prompts.length, 0);
});

test('区分存量、未知、修复、新增，必选存量失败不得自动修复或验收', async context => {
  const { run, prompts } = fixture(context);
  const result = await run([
    { command: 'echo historical; exit 1' },
    { command: 'if test -f result; then echo changed; else echo old; fi; exit 1' },
    { command: 'test -f result || { echo missing; exit 1; }' },
    { command: 'test ! -f result || { echo regression; exit 1; }' },
  ]);
  assert.equal(result.status, 'needs_human');
  assert.equal(result.verifyPassed, false);
  assert.deepEqual(result.gateResults.map(stage => stage.comparison), ['existing', 'unknown', 'fixed', 'new']);
  assert.equal(prompts.length, 1);
});

test('只发送新增必选错误，续跑也附项目规范，可选失败不阻断验收', async context => {
  const { run, prompts } = fixture(context);
  const result = await run([
    { command: 'echo historical; exit 1', required: false },
    { command: 'test ! -f result || grep -q fixed result || { echo regression; exit 1; }' },
  ]);
  assert.equal(result.status, 'pr_ready', result.reason);
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.match(prompt, /遵循项目规范/);
    assert.doesNotMatch(prompt, /historical/);
  }
  assert.match(prompts[1], /regression/);
});
