'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadTeam, saveTeamEntry, saveProjectGrant } = require('../src/team-store');
const { saveAiSettings } = require('../src/ai-settings');
const { prepareTeamQueue } = require('../src/team-preparation');
const { appendRound } = require('../src/shift-plan');

function fixture(context) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'team-preparation-')));
  context.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const userDataDir = path.join(root, 'data');
  const repoPath = path.join(root, 'project');
  fs.mkdirSync(repoPath, { mode: 0o700 });
  saveAiSettings(userDataDir, { version: 1, provider: 'codex', models: { codex: 'global-codex', claude: 'global-claude' } });
  const role = loadTeam(userDataDir).roles.find(entry => entry.id === 'developer');
  for (const [id, model, provider] of [['configured', 'role-model', 'codex'], ['routed', '', 'codex'], ['other-provider', '', 'claude']]) {
    saveTeamEntry(userDataDir, 'roles', { ...role, id, model, provider, accountId: `${provider}-cli`, preset: false }, loadTeam(userDataDir).revision);
  }
  saveProjectGrant(userDataDir, repoPath, { roleIds: ['configured', 'routed', 'other-provider', 'developer', 'planner', 'reviewer'],
    providers: ['codex', 'claude'], accountIds: ['codex-cli', 'claude-cli'], skillIds: [], mcpTools: [],
    permissions: { read: true, write: true, commands: [] } }, loadTeam(userDataDir).revision);
  return { root, userDataDir, repoPath };
}

test('task model overrides role default, role default overrides project route, then provider-specific global fallback', context => {
  const { userDataDir, repoPath } = fixture(context);
  const queue = { tasks: [
    { id: 'manual', roleId: 'configured', status: 'queued', provider: 'codex', model: 'task-model', modelExplicit: true },
    { id: 'role', roleId: 'configured', status: 'queued', provider: 'codex', model: 'project-route' },
    { id: 'route', roleId: 'routed', status: 'queued', provider: 'codex', model: 'project-route' },
    { id: 'global', roleId: 'other-provider', status: 'queued', provider: 'codex', model: 'wrong-provider-route' },
  ] };
  prepareTeamQueue(userDataDir, repoPath, queue);
  assert.deepEqual(queue.tasks.map(task => task.model), ['task-model', 'role-model', 'project-route', 'global-claude']);
  assert.equal(queue.tasks[3].provider, 'claude');
});

test('selected team expands once without changing other drafts, and next round gets new identities but frozen role versions', context => {
  const { userDataDir, repoPath } = fixture(context);
  const plan = { steps: [{ stepId: 'code', roleId: 'developer', title: 'Code', prompt: 'Implement', dependsOn: [] },
    { stepId: 'review', roleId: 'reviewer', title: 'Review', prompt: 'Review code', dependsOn: ['code'] }] };
  const untouched = { id: 'other', title: 'Other team', prompt: 'Other', status: 'queued', teamPlan: plan };
  const queue = { nextIdNum: 1, tasks: [
    { id: 'team', title: 'Team', prompt: 'Implement', status: 'queued', provider: 'codex', teamPlan: plan }, untouched,
  ] };
  const options = prepareTeamQueue(userDataDir, repoPath, queue, { selectedTaskIds: ['team'] });
  assert.deepEqual(options.selectedTaskIds, ['team', 'team:code', 'team:review']);
  assert.deepEqual(queue.tasks.find(task => task.id === 'other'), untouched);
  const parent = queue.tasks.find(task => task.id === 'team');
  assert.equal(parent.teamPlan.steps[0].roleVersion, 1);
  assert.equal(queue.tasks.find(task => task.id === 'team:code').verify.test, 'pending');
  assert.equal(queue.tasks.find(task => task.id === 'team:review').reportOnly, true);
  const serialized = JSON.stringify(queue);
  prepareTeamQueue(userDataDir, repoPath, queue, options);
  assert.equal(JSON.stringify(queue), serialized);
  const index = new Map(queue.tasks.map(task => [task.id, task]));
  const [nextParent] = appendRound(queue, [parent], index);
  assert.deepEqual(nextParent.dependsOn, []);
  const next = prepareTeamQueue(userDataDir, repoPath, queue, { selectedTaskIds: [nextParent.id] });
  const created = queue.tasks.filter(task => next.selectedTaskIds.includes(task.id));
  assert.equal(created.length, 3);
  assert.notEqual(created[0].collaborationId, parent.collaborationId);
  assert.equal(created[1].roleVersion, 1);
  assert.ok(created.every(task => !task.worktree && !task.sessionId && !task.handoffs && !task.artifact));
});
