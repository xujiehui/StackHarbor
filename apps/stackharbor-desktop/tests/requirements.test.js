'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const source = readFileSync(require.resolve('../src/renderer/requirements.js'), 'utf8');

function fixture(demoMode = false) {
  let nextId = 1;
  const context = {
    crypto: require('node:crypto'), modeReady: true, switchingRepo: false, loadFailed: false,
    activeRepo: demoMode ? null : {}, demoMode, startingShift: false, backgroundActive: false,
    getAiDefaults: provider => ({ provider: provider || 'codex', model: 'global-model' }),
    inFlight: new Map(), localActionId: null, stoppingLocal: false, lastSaveFailed: false,
    state: { tasks: [], shiftActive: false }, project: { requirements: [], conversations: [{ id: 'chat' }] },
    getWorkbenchData: () => context.project, persistState: () => true, renderAll() {},
    allocateTaskId: () => `T-${nextId++}`, createLocalTask(config) {
      assert.equal(demoMode, false);
      return { ...config, status: 'queued', local: true };
    },
  };
  runInNewContext(source, context);
  const requirement = context.createRequirementDraft('订单列表与导出', 'chat');
  const acceptanceCriteria = ['按状态筛选', '导出与列表一致'];
  const plan = context.parseRequirementPlan('列表 | | 分页 | 1\n导出 | 1 | 参数 | 2', acceptanceCriteria);
  const version = { ...requirement.versions[0], version: 2, acceptanceCriteria, plan };
  requirement.versions.push(version);
  return { context, requirement, version };
}

test('保存不派发，确认复用本地任务并固定版本、来源、前置和验收', () => {
  const { context, requirement, version } = fixture();
  assert.equal(context.state.tasks.length, 0);
  context.enqueueRequirement(requirement, version);
  const [list, exported] = context.state.tasks;
  assert.equal(list.local, true);
  assert.equal(list.provider, 'codex');
  assert.equal(list.model, 'global-model');
  assert.equal(exported.dependsOn, list.id);
  assert.equal(exported.requirementId, requirement.id);
  assert.equal(exported.requirementVersion, 2);
  assert.equal(exported.conversationId, 'chat');
  assert.deepEqual([...exported.acceptanceCriteria], ['导出与列表一致']);
  assert.equal(context.state.shiftActive, false);
  assert.throws(() => context.enqueueRequirement(requirement, version), /未入队/);
  requirement.versions.push({ ...version, version: 3, original: '新目标' });
  assert.doesNotMatch(exported.prompt, /新目标/);
  assert.equal(context.state.tasks.length, 2);
});

test('演示模式不创建真实任务，运行期间仅允许建档；切换后拒绝旧计划和对话', () => {
  const { context, requirement, version } = fixture(true);
  context.state.shiftActive = true;
  assert.throws(() => context.enqueueRequirement(requirement, version), /锁定/);
  context.createRequirementDraft('运行中保存');
  context.state.shiftActive = false;
  context.enqueueRequirement(requirement, version);
  assert.equal(context.state.tasks[0].simStep, 0);
  context.project = { requirements: [], conversations: [] };
  assert.throws(() => context.createRequirementDraft('跨项目', 'chat'), /当前项目/);
  assert.throws(() => context.enqueueRequirement(requirement, version), /当前项目/);
});

test('无效依赖、验收编号和漏项不允许建单', () => {
  const { context, requirement, version } = fixture();
  assert.throws(() => context.parseRequirementPlan('循环 | 1', []), /前置/);
  assert.throws(() => context.parseRequirementPlan('未知 ||| 3', ['一']), /编号/);
  version.plan.pop();
  assert.throws(() => context.enqueueRequirement(requirement, version), /每条标准/);
  assert.equal(context.state.tasks.length, 0);
});

test('导入草稿保留任务配置和独立验收项，确认后重映射多个前置', () => {
  const { context } = fixture();
  context.requirementPlanner = require('../src/renderer/planner');
  const original = JSON.stringify([
    { id: 'final', title: '联调', dependsOn: ['list', 'export'], acceptance: '联调通过' },
    { id: 'list', title: '列表', provider: 'codex', model: 'custom', plannedFiles: ['list.js'], acceptance: '列表正确' },
    { id: 'export', title: '导出', budget: 3, acceptance: '导出正确' },
  ]);
  const acceptanceCriteria = ['兼容旧接口'];
  const plan = context.parseRequirementPlan(original, acceptanceCriteria);
  const requirement = context.createRequirementDraft(original, null, { source: '任务.json', goal: '筛选', scope: '列表和导出',
    exclusions: '不改接口', sharedCriteria: ['兼容旧接口'], acceptanceCriteria, plan });
  assert.equal(context.state.tasks.length, 0);
  context.enqueueRequirement(requirement, requirement.versions[0]);
  const [list, exported, integration] = context.state.tasks;
  assert.deepEqual([...integration.dependsOn], [list.id, exported.id]);
  assert.deepEqual([...list.acceptanceCriteria], ['兼容旧接口', '列表正确']);
  assert.equal(list.provider, 'codex');
  assert.equal(list.model, 'custom');
  list.plannedFiles.push('other.js');
  assert.deepEqual(plan[0].draft.plannedFiles, ['list.js']);
  assert.equal(Object.hasOwn(exported, 'budget'), false);
  assert.match(list.prompt, /目标：筛选[\s\S]*不做：不改接口/);
  assert.throws(() => context.parseRequirementPlan('[{"title":"循环","dependsOn":"D1"}]', []), /环路/);
});

test('重试以当前状态为准，联合验收只适用于已确认的版本和运行结果', () => {
  const { context, requirement, version } = fixture();
  const summary = (target = version) => context.summarizeRequirement(requirement, target, context.state.tasks);
  assert.equal(summary(requirement.versions[0]).status, '草稿');
  assert.equal(summary().status, '待确认');
  context.enqueueRequirement(requirement, version);
  const [list, exported] = context.state.tasks;
  Object.assign(list, { status: 'approved', commitSha: 'first' });
  Object.assign(exported, { status: 'needs_human', verify: { test: 'fail' } });
  assert.equal(summary().status, '受阻');
  exported.status = 'queued';
  assert.equal(summary().status, '待执行');
  exported.status = 'verifying';
  assert.equal(summary().status, '执行中');
  Object.assign(exported, { status: 'ready_for_review', verify: { test: 'pass' }, commitSha: 'second' });
  assert.equal(summary().status, '待验收');
  exported.status = 'merged';
  const evidenceKey = context.requirementEvidenceKey(context.state.tasks);
  context.window = { confirm: () => false };
  context.confirmRequirementReview(requirement, version, evidenceKey);
  assert.ok(summary().needsJointReview);
  context.window.confirm = () => true;
  context.confirmRequirementReview(requirement, version, evidenceKey);
  context.state.tasks.reverse();
  assert.equal(summary().status, '已验收');
  assert.equal(list.status, 'approved');
  exported.runs = [{ id: 'new-run' }];
  assert.ok(summary().needsJointReview);
  assert.throws(() => context.confirmRequirementReview(requirement, version, evidenceKey), /已变化/);
  assert.equal(version.jointReviews.length, 1);
});

test('跨批次按版本汇总，失败或丢失记录受阻，单项验收不等于联合验证', () => {
  const { context, requirement, version } = fixture();
  context.enqueueRequirement(requirement, version);
  const [list, exported] = context.state.tasks;
  const summary = () => context.summarizeRequirement(requirement, version, context.state.tasks);
  Object.assign(list, { shiftStartedAt: 1, status: 'approved' });
  Object.assign(exported, { shiftStartedAt: 2, status: 'needs_human' });
  context.state.tasks.unshift({ ...list, requirementVersion: 1, status: 'failed' }, { status: 'failed' });
  assert.equal(summary().tasks.length, 2);
  assert.equal(summary().status, '受阻');
  exported.status = 'approved';
  assert.match(summary().status, /待联合验证/);
  exported.gateResults = [{ required: true, passed: false }];
  assert.equal(summary().status, '受阻');
  context.state.tasks.pop();
  assert.equal(summary().status, '受阻');
});

test('队列清理保留跨批次交付、联合验收和失败记录，写盘失败恢复，导出不泄漏日志和凭据', () => {
  const { context, requirement, version } = fixture();
  context.redactReport = require('../src/renderer/privacy').redactReport;
  context.reviewTools = require('../src/renderer/review-tools');
  context.statusMeta = { approved: { label: '已验收' } };
  context.enqueueRequirement(requirement, version);
  const [first, second] = context.state.tasks;
  Object.assign(first, { status: 'approved', shiftStartedAt: 1000, commitSha: 'C1', conclusion: '通过 token=secret-value',
    logs: ['rawLog'], diffs: [{ file: 'index.js', lines: ['source-private'] }],
    runs: [{ id: 'r1', status: 'failed', reason: '曾经失败', startedAt: 1 }, { id: 'r2', status: 'approved', startedAt: 2 }] });
  Object.assign(second, { status: 'approved', shiftStartedAt: 2000, commitSha: 'C2' });
  context.window = { confirm: () => true };
  context.confirmRequirementReview(requirement, version, context.requirementEvidenceKey(context.state.tasks));
  const undo = context.archiveRequirementTasks(context.project, [first]);
  assert.equal(context.summarizeRequirement(requirement, version, [second]).status, '已验收');
  const report = context.requirementMarkdown(requirement, version, [second], '项目');
  for (const value of ['曾经失败', 'index.js', '队列已清理', '匹配当前结果', 'C1', 'C2']) assert.ok(report.includes(value), value);
  assert.doesNotMatch(report + JSON.stringify(version.archivedDeliveries), /rawLog|source-private|secret-value/);
  undo();
  assert.equal(context.summarizeRequirement(requirement, version, [second]).status, '受阻');
  assert.equal(Object.hasOwn(version, 'archivedDeliveries'), false);
  context.archiveRequirementTasks(context.project, [{ ...first, status: 'queued' }]);
  assert.equal(Object.hasOwn(version, 'archivedDeliveries'), false);
});

test('不将排队待重试的旧结论作为本次交付，必选门禁未知时阻止通过', () => {
  const { context, requirement, version } = fixture();
  context.reviewTools = require('../src/renderer/review-tools');
  context.statusMeta = {};
  context.enqueueRequirement(requirement, version);
  const [first, second] = context.state.tasks;
  first.conclusion = '旧的验收结论';
  const report = context.requirementMarkdown(requirement, version, context.state.tasks, '项目');
  assert.doesNotMatch(report, /旧的验收结论/);
  Object.assign(first, { status: 'approved', gateResults: [{ required: true, status: 'unknown' }] });
  second.status = 'merged';
  assert.equal(context.summarizeRequirement(requirement, version, context.state.tasks).status, '受阻');
});
