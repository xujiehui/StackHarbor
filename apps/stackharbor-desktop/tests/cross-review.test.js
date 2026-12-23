'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { NightShiftDesktopEngine } = require('../src/engine');

function assertNoCostFields(...records) {
  for (const record of records) {
    for (const field of ['costUsd', 'costUnknown', 'reviewCostUsd']) {
      assert.equal(Object.hasOwn(record, field), false, `不应生成费用字段 ${field}`);
    }
  }
}

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-fake-review-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoPath = path.join(root, 'repo');
  fs.mkdirSync(repoPath);
  const git = (...args) => execFileSync('git', args, { cwd: repoPath });
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('commit', '--allow-empty', '-qm', 'base');
  const engine = new NightShiftDesktopEngine(root);
  const events = [];
  engine.on('event', event => events.push(event));
  const claudeCmd = path.join(root, 'fake-cli');
  fs.writeFileSync(claudeCmd, `#!/usr/bin/env node
    const fs = require('fs');
    const args = process.argv.slice(2);
    if (!args.includes('--tools')) {
      fs.writeFileSync('example', 'password="super-secret"\\n' + 'abc\\n'.repeat(205) + 'last-line');
      console.log(JSON.stringify({type:'result', total_cost_usd:0.5, result:'done'}));
    } else {
      const input = fs.readFileSync(0, 'utf8');
      const model = args.find(value => value.startsWith('--model=')).slice(8);
      fs.appendFileSync(__dirname + '/reviews', JSON.stringify({args, input, cwd:process.cwd(), files:fs.readdirSync('.')}) + '\\n');
      if (model === 'wait') setInterval(() => {}, 1000);
      else {
        const result = JSON.stringify({severity:model === 'block' ? 'high' : 'low', summary:'test'});
        console.log(JSON.stringify({type:'result', subtype:'success', total_cost_usd:model === 'unknown' ? null : 0.25, result:model === 'bad' ? '{}' : result}));
        if (model === 'fail') process.exitCode = 1;
      }
    }`, { mode: 0o755 });
  const run = (model, options = {}, task = {}) => engine.runLocalTask({ id: 'test', title: 'private task', retries: 2, ...task }, {
    repoPath, claudeCmd, verifyCmd: `echo gate >> "${root}/gates"`,
    crossReview: model && { enabled: true, model, rounds: 2, blockLevel: 'high', ...options },
  });
  return { engine, root, events, run };
}

test('默认关闭；独立会话仅输入完整脱敏差异，不产生费用结果和事件也不传预算参数', async context => {
  const { root, run, events } = fixture(context);
  const defaultResult = await run();
  assert.equal(defaultResult.status, 'pr_ready');
  assertNoCostFields(defaultResult);
  assert.equal(fs.existsSync(path.join(root, 'reviews')), false);
  events.length = 0;
  const result = await run('sonnet');
  assert.equal(result.status, 'pr_ready', result.reason);
  assert.equal(result.reviewResults.length, 2);
  assertNoCostFields(result, ...result.reviewResults);
  assert.deepEqual(events.filter(event => event.type === 'cost' || event.type === 'review_cost'), []);
  const calls = fs.readFileSync(path.join(root, 'reviews'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(calls.every(({ args }) => !args.includes('--max-budget-usd')));
  assert.notEqual(calls[0].cwd, calls[1].cwd);
  for (const { args, input, cwd, files } of calls) {
    assert.deepEqual(files, []);
    assert.equal(fs.existsSync(cwd), false);
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.doesNotMatch(input + args.join(' '), /super-secret|private task|--resume/);
    assert.match(input, /last-line/);
  }
});

test('达到阈值立即阻断，不自动修复；用户重跑再次验证和审查', async context => {
  const { root, run } = fixture(context);
  const blocked = await run('block');
  assert.equal(blocked.status, 'needs_human');
  assert.equal(blocked.reviewResults[0].status, 'blocked');
  assert.equal(blocked.attempt, 1);
  assert.equal(blocked.commitSha, '');
  assertNoCostFields(blocked, ...blocked.reviewResults);
  const rerun = await run('sonnet', {}, { worktree: blocked, feedback: 'fix' });
  assert.equal(rerun.status, 'pr_ready', rerun.reason);
  assert.equal(rerun.reviewResults.length, 2);
  assertNoCostFields(rerun, ...rerun.reviewResults);
  assert.equal(fs.readFileSync(path.join(root, 'gates'), 'utf8'), 'gate\ngate\n');
});

test('忽略旧费用输出和预算配置，CLI 失败与格式无效仍拒绝放行', async context => {
  const { run } = fixture(context);
  for (const model of ['fail', 'bad']) {
    const result = await run(model);
    assert.equal(result.status, 'needs_human');
    assert.equal(result.reviewResults.length, 1);
    assertNoCostFields(result, ...result.reviewResults);
    assert.equal(result.commitSha, '');
  }
  for (const [model, budgetUsd] of [['unknown', 0], ['sonnet', 0.1], ['sonnet', undefined]]) {
    const result = await run(model, { budgetUsd });
    assert.equal(result.status, 'pr_ready', result.reason);
    assert.equal(result.reviewResults.length, 2);
    assertNoCostFields(result, ...result.reviewResults);
  }
});

test('审查进程响应取消和超时', async context => {
  const { engine, run } = fixture(context);
  function cancel(event) {
    if (event.type === 'review_started') setTimeout(() => engine.stopTask('test'), 100);
  }
  engine.on('event', cancel);
  assert.equal((await run('wait')).status, 'canceled');
  engine.off('event', cancel);
  const spawn = engine._spawnWithTimeout.bind(engine);
  engine._spawnWithTimeout = (command, args, cwd, task, timeout, phase, input) =>
    spawn(command, args, cwd, task, phase === 'review' ? 100 : timeout, phase, input);
  const result = await run('wait');
  assert.equal(result.status, 'needs_human');
  assert.match(result.reason, /审查超时/);
});

test('Codex 交叉审查禁用工具与 MCP、传入模型，不生成费用且仍校验轮次、失败和严重度', async () => {
  const { runCrossReview } = require('../src/cross-review');
  const directories = new Set();
  let severity = 'low';
  let failed = false;
  const events = [];
  const run = { canceled: false };
  const execute = async (args, directory, input, provider) => {
    directories.add(directory);
    assert.equal(provider, 'codex');
    if (args[0] === 'mcp') return { code: 0, stdout: '[{"name":"fixture"}]' };
    assert.ok(args.includes('--model=configured-model'));
    assert.ok(args.includes('features.shell_tool=false'));
    assert.ok(args.includes('mcp_servers={"fixture"={command="/usr/bin/false",enabled=false}}'));
    assert.ok(!args.includes('--max-budget-usd'));
    assert.doesNotMatch(input, /super-secret/);
    assert.match(input, /changed-line/);
    return { code: 0, stdout: [
      { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ severity, summary: 'review result' }) } },
      { type: failed ? 'turn.failed' : 'turn.completed' },
    ].map(event => JSON.stringify(event)).join('\n') };
  };
  const config = { provider: 'codex', model: 'configured-model', rounds: 2, blockLevel: 'high' };
  const review = results => runCrossReview({ config, diff: 'password=super-secret\nchanged-line', files: ['example'],
    run, deadline: Date.now() + 60000, execute, emit: type => events.push(type), results });
  const results = [];
  assert.equal(await review(results), null);
  assert.equal(results.length, 2);
  assert.ok(results.every(result => result.provider === 'codex' && result.status === 'passed'));
  assertNoCostFields(...results);
  severity = 'high';
  const blocked = [];
  assert.match(await review(blocked), /阻断/);
  assert.equal(blocked.length, 1);
  assertNoCostFields(...blocked);
  severity = 'low';
  failed = true;
  assert.match(await review([]), /结果无效/);
  run.canceled = true;
  assert.match(await review([]), /取消/);
  assert.ok(events.every(type => type !== 'cost' && type !== 'review_cost'));
  for (const directory of directories) assert.equal(fs.existsSync(directory), false);
});

test('引擎按审查工具传递 Codex 登录目录，不混用 Claude 凭据或主任务工具', async context => {
  const { root, engine } = fixture(context);
  const previous = { CODEX_HOME: process.env.CODEX_HOME, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
  context.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.CODEX_HOME = path.join(root, 'codex-login-fixture');
  process.env.ANTHROPIC_API_KEY = 'nightshift-claude-fixture';
  const codexCmd = path.join(root, 'codex-fixture');
  fs.writeFileSync(codexCmd, `#!/usr/bin/env node
    const assert = require('node:assert/strict');
    assert.equal(process.env.CODEX_HOME, ${JSON.stringify(process.env.CODEX_HOME)});
    assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
    if (process.argv[2] === 'mcp') console.log('[]');
    else {
      assert.ok(process.argv.includes('--model=review-model'));
      const input = require('node:fs').readFileSync(0, 'utf8');
      assert.ok(input.includes('last-line'));
      console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message',text:JSON.stringify({severity:'low',summary:'reviewed'})}}));
      console.log(JSON.stringify({type:'turn.completed'}));
    }
  `, { mode: 0o755 });
  const result = await engine.runLocalTask({ id: 'codex-review', title: 'review fixture', runtime: 'claude' }, {
    repoPath: path.join(root, 'repo'), claudeCmd: path.join(root, 'fake-cli'), codexCmd, verifyCmd: 'true',
    crossReview: { enabled: true, provider: 'codex', model: 'review-model', rounds: 1, blockLevel: 'high' },
  });
  assert.equal(result.status, 'pr_ready', result.reason);
  assert.equal(result.reviewResults[0].provider, 'codex');
  assertNoCostFields(result, ...result.reviewResults);
});
