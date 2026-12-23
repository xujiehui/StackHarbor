'use strict';

const { expandTeamTasks } = require('./team-plan');
const { compileRolePolicy, loadTeam } = require('./team-store');
const { loadAiSettings } = require('./ai-settings');
const { resolveDefaults } = require('./renderer/ai-config');

function prepareTeamQueue(userDataDir, repoPath, queue, options = {}) {
  const previousSelection = options.selectedTaskIds && new Set(options.selectedTaskIds);
  const expandable = new Set(queue.tasks.filter(task => !previousSelection || previousSelection.has(task.id)).map(task => task.id));
  // 非本批任务原样保留，避免确认一个团队时改写其他草稿。
  const candidates = queue.tasks.map(task => !expandable.has(task.id) && task.teamPlan ? { ...task, teamPlan: undefined } : task);
  const expanded = expandTeamTasks(candidates);
  for (const task of expanded) {
    if (task.parentTaskId) Object.assign(task, {
      logs: task.logs || [], diffs: task.diffs || [], aiSummary: task.aiSummary || [], duration: task.duration || '—',
      verify: task.verify || { test: 'pending', diffGuard: 'pending' }, verifyTail: task.verifyTail || '', branch: task.branch || '',
    });
    if (!expandable.has(task.id) && !task.parentTaskId) {
      const original = queue.tasks.find(candidate => candidate.id === task.id);
      if (original?.teamPlan) task.teamPlan = structuredClone(original.teamPlan);
    }
  }
  const settings = loadAiSettings(userDataDir);
  for (const task of expanded) {
    if (!task.roleId || !['queued', 'cooling_down'].includes(task.status) ||
        (previousSelection && !previousSelection.has(task.id) && !previousSelection.has(task.parentTaskId))) continue;
    const selection = { roleId: task.roleId, ...(task.roleVersion ? { roleVersion: task.roleVersion } : {}),
      ...(task.roleProviderExplicit ? { provider: task.provider } : {}), ...(task.modelExplicit && task.model ? { model: task.model } : {}) };
    let policy = compileRolePolicy(userDataDir, repoPath, selection, resolveDefaults(settings));
    const routedModel = !selection.model && !policy.role.model && task.provider === policy.provider && task.model;
    policy = compileRolePolicy(userDataDir, repoPath, { ...selection, ...(routedModel ? { model: routedModel } : {}) },
      resolveDefaults(settings, policy.provider));
    Object.assign(task, { provider: policy.provider, model: policy.model, roleVersion: policy.role.version,
      roleAuthorization: policy, reportOnly: policy.role.kind !== 'execute' || !policy.permissions.write });
  }
  if (queue.crossReview?.enabled && (queue.crossReview.roleId || expanded.some(task => task.roleId || task.teamMerge))) {
    const review = queue.crossReview;
    const policy = compileRolePolicy(userDataDir, repoPath, { roleId: review.roleId || 'reviewer',
      ...(review.roleVersion ? { roleVersion: review.roleVersion } : {}),
      ...(review.provider ? { provider: review.provider } : {}), ...(review.model ? { model: review.model } : {}) }, resolveDefaults(settings));
    if (policy.role.kind !== 'review') throw new Error('交叉审查必须选择只读审查角色。');
    queue.crossReview = { ...review, roleId: policy.role.id, roleVersion: policy.role.version, provider: policy.provider, model: policy.model };
  }
  for (const parent of expanded.filter(task => task.teamMerge)) {
    if (!previousSelection || previousSelection.has(parent.id)) parent.teamGrantVersion = loadTeam(userDataDir).projects[repoPath]?.version;
    for (const step of parent.teamPlan?.steps || []) {
      const child = expanded.find(task => task.parentTaskId === parent.id && task.stepId === step.stepId);
      if (child?.roleVersion) step.roleVersion = child.roleVersion;
    }
  }
  queue.tasks = expanded;
  return { ...options, ...(previousSelection ? { selectedTaskIds: expanded.filter(task => previousSelection.has(task.id) ||
    previousSelection.has(task.parentTaskId)).map(task => task.id) } : {}) };
}

function describeTeamTask(task) {
  const policy = task.roleAuthorization;
  if (task.teamMerge) return `${task.id} · 隔离汇合并重新验证（${task.collaborationId}）`;
  if (!policy) return '';
  return `${task.id} · ${policy.role.name} v${policy.role.version} · ${policy.provider}/${policy.model || 'CLI 默认模型'}` +
    ` · ${policy.permissions.write ? '可修改代码' : '只读'} · 命令 ${policy.permissions.commands.length} 项` +
    ` · Skills ${policy.skills.length} 项 · MCP ${policy.servers.reduce((total, server) => total + server.tools.length, 0)} 项`;
}

module.exports = { prepareTeamQueue, describeTeamTask };
