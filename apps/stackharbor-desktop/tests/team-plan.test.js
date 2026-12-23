'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { expandTeamTasks, getTeamEligibility } = require('../src/team-plan');
const { checkDependencies, getQueueEligibility } = require('../src/renderer/local-shift');

function makeStep(stepId, dependsOn = []) {
  return { stepId, roleId: 'developer', roleVersion: 2, title: stepId, prompt: `Complete ${stepId}`, dependsOn };
}

function makeParent(steps = [makeStep('code'), makeStep('report')]) {
  return { id: 'T-12', title: 'Feature', prompt: 'Original requirement', status: 'queued', roleId: 'old-role',
    roleVersion: 1, retries: 2, provider: 'codex', model: 'test-model', timeoutMin: 15, dependsOn: ['business'],
    plannedFiles: ['src/example.js'], requirementId: 'requirement', projectContext: { version: 1 },
    logs: [{ msg: 'Old evidence' }], aiSummary: ['Old summary'], effectivePolicy: { write: true },
    teamPlan: { steps } };
}

test('expansion uses ordinary queue children, preserves business dependencies and includes every leaf', () => {
  const parent = makeParent([makeStep('plan'), makeStep('left', ['plan']), makeStep('right', ['plan']),
    makeStep('review', ['left', 'right'])]);
  const original = [{ id: 'business', status: 'approved', commitSha: 'business-commit' }, parent];
  const snapshot = structuredClone(original);
  const expanded = expandTeamTasks(original);
  const merged = expanded.find(task => task.id === parent.id);
  const children = expanded.filter(task => task.parentTaskId === parent.id);
  assert.deepEqual(original, snapshot);
  assert.equal(expanded.length, 6);
  assert.equal(merged.title, parent.title);
  assert.equal(merged.prompt, parent.prompt);
  assert.equal(merged.roleId, '');
  assert.equal(merged.roleVersion, undefined);
  assert.equal(merged.teamMerge, true);
  assert.equal(merged.collaborationExpanded, true);
  assert.match(merged.collaborationId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(merged.dependsOn, ['business', 'T-12:review']);
  assert.deepEqual(merged.mergeSourceIds, children.map(task => task.id));
  assert.deepEqual(merged.teamPlan, parent.teamPlan);
  assert.deepEqual(children.map(task => task.dependsOn), [['business'], ['T-12:plan'], ['T-12:plan'], ['T-12:left', 'T-12:right']]);
  assert.equal(checkDependencies(expanded), '');
  for (const child of children) {
    assert.equal(child.title, `Feature / ${child.stepId}`);
    assert.equal(child.prompt, `Complete ${child.stepId}`);
    assert.equal(child.roleVersion, 2);
    assert.equal(child.collaborationId, merged.collaborationId);
    assert.equal(child.status, 'queued');
    assert.equal(child.attempt, 0);
    assert.equal(child.retries, 2);
    assert.equal(child.provider, 'codex');
    assert.equal(child.worktree, undefined);
    assert.equal(child.sessionId, undefined);
    assert.equal(child.logs, undefined);
    assert.equal(child.aiSummary, undefined);
    assert.equal(child.effectivePolicy, undefined);
    assert.equal(child.outputType, undefined);
  }
  children[0].plannedFiles.push('another-file');
  assert.deepEqual(parent.plannedFiles, ['src/example.js']);
  assert.deepEqual(children[1].plannedFiles, ['src/example.js']);
  const twoLeaves = expandTeamTasks([makeParent()])[0];
  assert.deepEqual(twoLeaves.dependsOn, ['business', 'T-12:code', 'T-12:report']);
});

test('expansion is idempotent, deterministic and rejects colliding or unsafe child IDs', () => {
  const parent = makeParent();
  const expanded = expandTeamTasks([parent]);
  assert.deepEqual(expandTeamTasks(expanded), expanded);
  assert.deepEqual(expandTeamTasks([parent]).map(task => task.id), expanded.map(task => task.id));
  assert.throws(() => expandTeamTasks([parent, { id: 'T-12:code' }]), /already exists/);
  assert.throws(() => expandTeamTasks([parent, parent]), /duplicate/);
  assert.throws(() => expandTeamTasks([parent], () => '../unsafe'), /safe identifiers/);
  assert.throws(() => expandTeamTasks([parent], () => 'a'.repeat(161)), /160/);
  assert.throws(() => expandTeamTasks([parent], () => 'same'), /already exists/);
  let sequence = 0;
  assert.deepEqual(expandTeamTasks([parent], () => `allocated-${++sequence}`).slice(1).map(task => task.id), ['allocated-1', 'allocated-2']);
  const longParent = { ...parent, id: 'P'.repeat(160), teamPlan: { steps: [makeStep('S'.repeat(64))] } };
  const childId = expandTeamTasks([longParent])[1].id;
  assert.ok(childId.length <= 160);
  assert.equal(expandTeamTasks([longParent])[1].id, childId);
});

test('invalid plans and previously executed parents fail atomically', () => {
  const invalidSteps = [[], Array.from({ length: 13 }, (_, index) => makeStep(`step-${index}`)),
    [makeStep('same'), makeStep('same')], [makeStep('bad/id')],
    [makeStep('first', ['unknown'])], [makeStep('first', ['second']), makeStep('second', ['first'])],
    [{ ...makeStep('first'), roleVersion: 0 }], [{ ...makeStep('first'), stepId: ['first'] }],
    [{ ...makeStep('first'), roleId: ['developer'] }]];
  for (const steps of invalidSteps) {
    const parent = makeParent(steps);
    const snapshot = structuredClone(parent);
    assert.throws(() => expandTeamTasks([parent]));
    assert.deepEqual(parent, snapshot);
  }
  for (const execution of [{ worktree: {} }, { sessionId: 'session' }, { runs: [{}] }, { processInfo: { pid: 1 } }]) {
    assert.throws(() => expandTeamTasks([{ ...makeParent(), ...execution }]), /existing worktree, session or runs/);
  }
  assert.throws(() => expandTeamTasks([{ ...makeParent(), dependsOn: ['T-12:code'] }]), /refer back/);
  assert.doesNotThrow(() => expandTeamTasks([{ ...makeParent(), runs: [], sessionId: '' }]));
});

test('team readiness accepts report artifacts without fake commits and separates divergent code bases', () => {
  const firstCommit = 'a'.repeat(40);
  const secondCommit = 'b'.repeat(40);
  const report = { id: 'report', status: 'ready_for_review', reportOnly: true, roleId: 'reviewer', roleVersion: 3,
    artifact: { id: 'artifact-id', summary: 'API_KEY=private-value\nReview passed' } };
  const code = { id: 'code', status: 'approved', commitSha: firstCommit, aiSummary: ['Implementation complete'] };
  const secondCode = { id: 'second-code', status: 'merged', commitSha: secondCommit };
  const task = { id: 'receiver', status: 'queued', parentTaskId: 'parent', dependsOn: ['report', 'code', 'second-code'] };
  const result = getTeamEligibility(task, [report, code, secondCode]);
  assert.equal(result.ready, true);
  assert.deepEqual(result.baseRefs, [firstCommit, secondCommit]);
  assert.deepEqual(result.teamBaseRefs, [firstCommit, secondCommit]);
  assert.equal(result.artifactInputs.length, 2);
  assert.equal(result.artifactInputs[0].id, 'report');
  assert.equal(result.artifactInputs[0].artifactId, 'artifact-id');
  assert.equal(result.artifactInputs[0].role, 'reviewer');
  assert.equal(result.artifactInputs[0].roleVersion, 3);
  assert.doesNotMatch(result.artifactInputs[0].summary, /private-value/);
  assert.deepEqual(getTeamEligibility({ ...task, teamMerge: true, dependsOn: ['report'] }, new Map([['report', report]])).baseRef, undefined);
  assert.equal(getTeamEligibility({ ...task, dependsOn: ['code'] }, [code]).baseRef, firstCommit);
  assert.deepEqual(getTeamEligibility({ ...task, dependsOn: ['missing'] }, []), { blocked: true });
  assert.deepEqual(getTeamEligibility({ ...task, dependsOn: ['code'] }, [{ ...code, status: 'running' }]), { blocked: true });
  assert.deepEqual(getTeamEligibility({ ...task, dependsOn: ['report'] }, [{ ...report, artifact: undefined }]), { blocked: true });
  assert.deepEqual(getTeamEligibility({ ...task, dependsOn: ['report'] }, [{ ...report, commitSha: firstCommit }]), { blocked: true });
  assert.deepEqual(getTeamEligibility({ ...task, dependsOn: ['code'] }, [{ ...code, commitSha: '' }]), { blocked: true });
  assert.deepEqual(getTeamEligibility({ ...task, status: 'cooling_down', cooldownUntil: 20 }, [], 10), { waiting: true });
  assert.deepEqual(getTeamEligibility({ ...task, status: 'running' }, []), {});
});

test('ordinary tasks retain the existing commit-only dependency rules', () => {
  const report = { id: 'report', status: 'approved', reportOnly: true, artifact: { summary: 'A real report' } };
  const code = { id: 'code', status: 'approved', commitSha: 'existing-reference' };
  for (const dependsOn of [[], ['report'], ['code'], ['code', 'report']]) {
    const task = { id: 'ordinary', status: 'queued', dependsOn };
    assert.deepEqual(getTeamEligibility(task, [report, code]), getQueueEligibility(task, [report, code]));
  }
});
