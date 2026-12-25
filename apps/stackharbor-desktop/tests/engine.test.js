'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { test } = require('node:test');
const { once } = require('events');
const { getDeadline, getQueueEligibility, recoverInterruptedTasks } = require('../src/renderer/local-shift');
const {
  evaluateDiffGuard,
  LoopDetector,
  NightShiftDesktopEngine,
} = require('../src/engine');

// 1. Diff Guard: protected path hit
const g1 = evaluateDiffGuard(['src/billing.ts', '.env.production']);
assert.strictEqual(g1.ok, false);
assert.strictEqual(g1.reason, 'protected_path_modified');

// 2. Diff Guard: migrations glob hit
const g2 = evaluateDiffGuard(['migrations/0003_add_index.sql']);
assert.strictEqual(g2.ok, false);

// 3. Diff Guard: max files exceeded
const manyFiles = Array.from({ length: 51 }, (_, i) => `src/file_${i}.ts`);
const g3 = evaluateDiffGuard(manyFiles);
assert.strictEqual(g3.ok, false);
assert.strictEqual(g3.reason, 'max_files_exceeded');

// 4. Diff Guard: clean diff passes
const g4 = evaluateDiffGuard(['src/billing/invoice.ts', 'src/billing/invoice.test.ts']);
assert.strictEqual(g4.ok, true);

// 5. Loop Detector: 4 consecutive identical failing tool calls with zero diff
const ld = new LoopDetector(4);
assert.strictEqual(ld.record('run_tests', 'pnpm test', true, 0).tripped, false);
assert.strictEqual(ld.record('run_tests', 'pnpm test', true, 0).tripped, false);
assert.strictEqual(ld.record('run_tests', 'pnpm test', true, 0).tripped, false);
assert.strictEqual(ld.record('run_tests', 'pnpm test', true, 0).tripped, true);

// 6. State persistence, including legacy fields.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-test-'));
const engine = new NightShiftDesktopEngine(tmpDir);
const saveRes = engine.saveState({ shiftCapUsd: 12, tasks: [{ id: 'T-01' }] });
assert.strictEqual(saveRes.ok, true);
const loaded = engine.loadState();
assert.strictEqual(loaded.shiftCapUsd, 12);
assert.strictEqual(loaded.tasks[0].id, 'T-01');
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log('ALL 6 NIGHTSHIFT DESKTOP ENGINE CHECKS PASSED');

process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 'NightShift Test';
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 'test@example.invalid';

function createFixture(context, source) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-local-'));
  context.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const repoPath = fs.realpathSync(fixture);
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath, stdio: 'ignore' });
  // The simulated CLI does not inherit the test process's Git identity variables.
  git('config', '--local', 'user.name', process.env.GIT_AUTHOR_NAME);
  git('config', '--local', 'user.email', process.env.GIT_AUTHOR_EMAIL);
  fs.writeFileSync(path.join(repoPath, 'README.md'), 'initial\n');
  git('add', 'README.md');
  git('commit', '-m', 'Initial');
  const executable = path.join(repoPath, 'test-agent');
  fs.writeFileSync(executable, `#!/bin/sh\nset -eu\n${source}\n`, { mode: 0o700 });
  fs.appendFileSync(path.join(repoPath, '.git', 'info', 'exclude'), '\n/.nightshift/\n/test-agent\n');
  const engine = new NightShiftDesktopEngine(path.join(repoPath, '.nightshift'));
  return { engine, repoPath, git, config: { repoPath, codexCmd: executable, verifyCmd: 'true' } };
}

test('本地任务预览新文件并生成隔离提交，原分支不变', async context => {
  const { engine, repoPath, git, config } = createFixture(context, "printf 'nightshift result\\n' > 'new file.txt'");
  const originalHead = git('rev-parse', 'HEAD');
  const result = await engine.runLocalTask({ id: 'T-01', runtime: 'codex', title: 'Test', prompt: 'Write file' }, config);
  assert.strictEqual(result.status, 'pr_ready', result.reason);
  assert.deepStrictEqual(result.changedFiles, ['new file.txt']);
  assert.ok(result.diffs[0].lines.some(line => line.s === '+nightshift result'));
  assert.strictEqual(git('show', `${result.branchName}:new file.txt`), 'nightshift result');
  assert.strictEqual(git('rev-parse', 'HEAD'), originalHead);
  assert.equal(git('show', '-s', '--format=%s', result.commitSha), 'Test (T-01)');
  assert.doesNotMatch(git('show', '-s', '--format=%B', result.commitSha), /AI 变更摘要/);
  assert.strictEqual(fs.existsSync(path.join(repoPath, 'new file.txt')), false);
  assert.equal(engine.confirmReview('T-01', repoPath, result, result.commitSha).ok, true);
  fs.appendFileSync(path.join(result.worktreePath, 'new file.txt'), 'unreviewed\n');
  assert.throws(() => engine.confirmReview('T-01', repoPath, result, result.commitSha), /不一致/);
  assert.equal(engine.discardLocalTask('T-01', repoPath, result).ok, true);
  assert.equal(fs.existsSync(result.worktreePath), false);
  assert.equal(git('branch', '--list', result.branchName), '');
});

test('验收将已验证的提交快进合并到本地目标分支，随后移除 Worktree', async context => {
  const summary = '新增 result.txt 保存验证结果。\napi_key=sk-fixture-secret-123456789';
  const agentEvent = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: summary } });
  const { engine, repoPath, git, config } = createFixture(context, `
    printf 'verified result\\n' > result.txt
    printf '%s\\n' '${agentEvent}'`);
  const result = await engine.runLocalTask({
    id: 'T-01', runtime: 'codex', title: '保存验证结果\r\n并记录证据', prompt: 'private-task-instructions',
  }, { ...config, gates: [
    { name: '结果文件检查', command: 'test -f result.txt' },
    { name: '可选检查', command: 'echo private-gate-output; exit 1', required: false },
    { name: '可选无输出检查', command: 'exit 1', required: false },
  ] });
  assert.equal(result.status, 'pr_ready', result.reason);
  const commitMessage = git('show', '-s', '--format=%B', result.commitSha);
  assert.equal(commitMessage.split('\n')[0], '保存验证结果 并记录证据 (T-01)');
  assert.match(commitMessage, /AI 变更摘要：\n新增 result\.txt 保存验证结果。/);
  assert.match(commitMessage, /变更文件（1）：\n- result\.txt/);
  assert.match(commitMessage, /结果文件检查：通过（必选）/);
  assert.match(commitMessage, /可选检查：失败（可选）/);
  assert.match(commitMessage, /可选无输出检查：未知（可选）/);
  assert.match(commitMessage, /api_key=\[已隐藏\]/);
  assert.doesNotMatch(commitMessage, /sk-fixture-secret|private-task-instructions|private-gate-output/);

  const review = engine.mergeReviewedTask('T-01', repoPath, result, result.commitSha, undefined, 'main');
  assert.equal(review.worktreeRemoved, true);
  assert.equal(git('rev-parse', 'refs/heads/main'), result.commitSha);
  assert.equal(git('show', '-s', '--format=%B', 'main'), commitMessage);
  assert.equal(fs.readFileSync(path.join(repoPath, 'result.txt'), 'utf8'), 'verified result\n');
  assert.equal(fs.existsSync(result.worktreePath), false);
  assert.equal(git('rev-parse', result.branchName), result.commitSha);
});

test('缺少任务标题时使用实际文件名，提交摘要清理控制字符并限制长度', async context => {
  const summary = `保存验证\u0000结果。\n${'详细说明。'.repeat(600)}\nsummary-tail-marker`;
  const agentEvent = JSON.stringify({ type: 'result', result: summary });
  const { engine, git, config } = createFixture(context, `
    touch result.txt
    printf '%s\\n' '${agentEvent}'`);
  const result = await engine.runLocalTask({ id: 'T-02', runtime: 'claude', title: '  ' }, {
    ...config, claudeCmd: config.codexCmd,
  });
  assert.equal(result.status, 'pr_ready', result.reason);
  const commitMessage = git('show', '-s', '--format=%B', result.commitSha);
  assert.equal(commitMessage.split('\n')[0], '更新 result.txt (T-02)');
  assert.match(commitMessage, /AI 变更摘要：\n保存验证结果。/);
  assert.match(commitMessage, /\.\.\.\n\n变更文件/);
  assert.doesNotMatch(commitMessage, /\u0000|summary-tail-marker/);
  assert.ok(commitMessage.length < 3000);
});

test('CLI 已提交且没有待提交改动时保留原文案，不创建额外提交', async context => {
  const { engine, git, config } = createFixture(context, `
    touch result.txt
    git add result.txt
    git -c user.useConfigOnly=true commit -m 'feat: save verified result'`);
  const result = await engine.runLocalTask({ id: 'T-03', runtime: 'codex', title: '保存验证结果' }, config);
  assert.equal(result.status, 'pr_ready', result.reason);
  assert.equal(git('show', '-s', '--format=%s', result.commitSha), 'feat: save verified result');
  assert.equal(git('rev-list', '--count', `${result.baseSha}..${result.commitSha}`), '1');
});

test('目标工作区不干净或分支已分叉时不合并、不移除 Worktree', async context => {
  const { engine, repoPath, git, config } = createFixture(context, 'touch result.txt');
  const result = await engine.runLocalTask({ id: 'T-01', runtime: 'codex', title: 'Fixture' }, config);
  assert.equal(result.status, 'pr_ready', result.reason);
  const approve = () => engine.mergeReviewedTask('T-01', repoPath, result, result.commitSha, undefined, 'main');

  fs.appendFileSync(path.join(repoPath, 'README.md'), 'local change\n');
  assert.throws(approve, /未提交改动/);
  assert.equal(git('rev-parse', 'HEAD'), result.baseSha);
  assert.equal(fs.existsSync(result.worktreePath), true);

  git('add', 'README.md');
  git('commit', '-m', 'Advance target independently');
  const targetHead = git('rev-parse', 'HEAD');
  assert.throws(approve, /已分叉/);
  assert.equal(git('rev-parse', 'HEAD'), targetHead);
  assert.equal(fs.existsSync(result.worktreePath), true);
});

test('合并成功但 Worktree 锁定时报告未清理，解锁后可以单独重试', async context => {
  const { engine, repoPath, git, config } = createFixture(context, 'touch result.txt');
  const result = await engine.runLocalTask({ id: 'T-01', runtime: 'codex', title: 'Fixture' }, config);
  assert.equal(result.status, 'pr_ready', result.reason);
  git('worktree', 'lock', result.worktreePath);

  const review = engine.mergeReviewedTask('T-01', repoPath, result, result.commitSha, undefined, 'main');
  assert.equal(review.worktreeRemoved, false);
  assert.match(review.warning, /已合并到 main/);
  assert.equal(git('rev-parse', 'HEAD'), result.commitSha);
  assert.equal(fs.existsSync(result.worktreePath), true);

  git('worktree', 'unlock', result.worktreePath);
  const cleanup = engine.mergeReviewedTask('T-01', repoPath, result, result.commitSha, undefined, 'main', true);
  assert.equal(cleanup.worktreeRemoved, true);
  assert.equal(fs.existsSync(result.worktreePath), false);
});

test('门禁失败后用指定模型在同一 Worktree 续跑，下游未指定则使用默认模型', async context => {
  const sessionId = 'abcdabcd-abcd-abcd-abcd-abcdabcdabcd';
  const { engine, config } = createFixture(context, `
    printf '%s\\n' '{"type":"thread.started","thread_id":"${sessionId}"}'
    case "$*" in
      *Downstream*)
        case "$*" in *--model*) exit 2 ;; esac
        test -f result.txt; touch downstream.txt ;;
      *"resume --model=gpt-6.1-sol ${sessionId} -- "*) printf 'fixed\\n' > result.txt ;;
      *"exec --json --model=gpt-6.1-sol -- "*) printf 'broken\\n' > result.txt ;;
      *) echo 'missing Codex model argument' >&2; exit 2 ;;
    esac`);
  const parent = await engine.runLocalTask({ id: 'T-01', title: 'Upstream', runtime: 'codex', model: 'gpt-6.1-sol', retries: 1 }, {
    ...config, verifyCmd: 'grep -q fixed result.txt || { echo "result is broken"; exit 1; }',
  });
  assert.equal(parent.status, 'pr_ready', parent.reason);
  assert.equal(parent.attempt, 2);
  assert.equal(parent.sessionId, sessionId);
  const child = await engine.runLocalTask({ id: 'T-02', title: 'Downstream', runtime: 'codex', baseRef: parent.commitSha }, config);
  assert.equal(child.status, 'pr_ready', child.reason);
  assert.deepEqual(child.changedFiles, ['downstream.txt']);
});

test('红线路径包括 CLI 已提交的文件，并且不会运行门禁或展示敏感内容', async context => {
  const { engine, config } = createFixture(context, `
    mkdir -p nested
    echo sentinel-secret > 'nested/.env local'
    git add -- 'nested/.env local'
    git commit -m 'Add fixture' >/dev/null`);
  const result = await engine.runLocalTask({ id: 'T-01', title: 'Fixture', runtime: 'codex' }, {
    ...config, verifyCmd: 'touch verify-ran',
  });
  assert.equal(result.status, 'needs_human');
  assert.equal(result.guard.reason, 'protected_path_modified');
  assert.deepEqual(result.changedFiles, ['nested/.env local']);
  assert.equal(result.diffs[0].protectedHit, true);
  assert.equal(JSON.stringify(result).includes('sentinel-secret'), false);
  assert.equal(fs.existsSync(path.join(result.worktreePath, 'verify-ran')), false);
});

test('取消任务会中止运行并保留 Worktree，不开始门禁', async context => {
  const { engine, config } = createFixture(context, "echo 'ready'; sleep 15; touch unfinished");
  const outputReady = once(engine, 'event');
  const execution = engine.runLocalTask({ id: 'T-01', title: 'Fixture', runtime: 'codex' }, { ...config, verifyCmd: 'touch verify-ran' });
  await outputReady;
  assert.equal(engine.stopTask('T-01').ok, true);
  const result = await execution;
  assert.equal(result.status, 'canceled', result.reason);
  assert.equal(fs.existsSync(result.worktreePath), true);
  assert.equal(fs.existsSync(path.join(result.worktreePath, 'verify-ran')), false);
});

test('供应方失败与限流仍报告错误，不记录 CLI 的费用字段', async context => {
  const { engine, config } = createFixture(context, `
    printf '%s\\n' '{"type":"result","subtype":"error_max_budget_usd","is_error":true,"total_cost_usd":0.5}'
    exit 1`);
  const result = await engine.runLocalTask({ id: 'T-01', title: 'Fixture', runtime: 'claude', budgetUsd: 0.5 }, { ...config, claudeCmd: config.codexCmd });
  assert.equal(result.status, 'needs_human');
  assert.equal(Object.hasOwn(result, 'costUsd'), false);
  fs.writeFileSync(config.codexCmd, "#!/bin/sh\necho 'HTTP 429 Too Many Requests' >&2\nexit 1\n");
  const limited = await engine.runLocalTask({ id: 'T-02', title: 'Fixture', runtime: 'codex' }, config);
  assert.equal(limited.status, 'cooling_down');
  assert.equal(Object.hasOwn(limited, 'costUsd'), false);
});

test('排班跨午夜，依赖使用验收提交，重启不会自动恢复正在执行的任务', () => {
  const now = new Date(2026, 11, 19, 23, 30);
  assert.equal(getDeadline('07:30', now), Number(new Date(2026, 11, 20, 7, 30)));
  const child = { id: 'T-02', dependsOn: 'T-01', status: 'queued' };
  assert.equal(getQueueEligibility(child, [], now).blocked, true);
  assert.equal(getQueueEligibility(child, [{ id: 'T-01', status: 'ready_for_review', commitSha: 'abc' }], now).baseRef, 'abc');
  assert.equal(getQueueEligibility(child, [{ id: 'T-01', status: 'merged', commitSha: 'abc' }], now).baseRef, 'abc');
  assert.equal(getQueueEligibility({ ...child, status: 'cooling_down', cooldownUntil: Number(now) + 1000 }, [], now).waiting, true);
  assert.equal(recoverInterruptedTasks([{ ...child, status: 'running' }])[0].status, 'needs_human');
});

test('Claude 忽略旧任务预算，仍按配置自动修复，不传预算参数或记录费用', async context => {
  const { engine, config } = createFixture(context, `
    case " $* " in *" --max-budget-usd "*) echo 'unexpected budget argument' >&2; exit 2 ;; esac
    if test -f first-attempt; then printf 'fixed\\n' > result.txt
    else touch first-attempt; printf 'broken\\n' > result.txt; fi
    printf '%s\\n' '{"type":"result","subtype":"success","result":"updated"}'`);
  const result = await engine.runLocalTask({ id: 'unknown-cost', runtime: 'claude', budgetUsd: 0, retries: 1 }, {
    ...config, claudeCmd: config.codexCmd, verifyCmd: 'test "$(cat result.txt)" = fixed',
  });
  assert.equal(result.status, 'pr_ready', result.reason);
  assert.equal(result.attempt, 2);
  assert.equal(Object.hasOwn(result, 'costUnknown'), false);
  assert.equal(Object.hasOwn(result, 'costUsd'), false);
});
