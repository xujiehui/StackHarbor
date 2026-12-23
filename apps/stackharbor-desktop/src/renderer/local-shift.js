'use strict';

function getDeadline(time, now = new Date()) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return Infinity;
  const [hours, minutes] = time.split(':').map(Number);
  const deadline = new Date(now);
  deadline.setHours(hours, minutes, 0, 0);
  if (deadline <= now) deadline.setDate(deadline.getDate() + 1);
  return Number(deadline);
}

function dependencyIds(task) {
  if (!task.dependsOn) return [];
  return Array.isArray(task.dependsOn) ? [...new Set(task.dependsOn)] : [task.dependsOn];
}

function isHistoryTask(task) {
  return ['merged', 'approved', 'published', 'discarded'].includes(task.status);
}

function getTaskReferenceIds(task) {
  return [...new Set([
    ...dependencyIds(task), task.parentTaskId, ...(task.mergeSourceIds || []),
    ...(task.teamBusinessDependsOn || []), ...(task.codeSourceIds || []),
  ].filter(Boolean))];
}

function getTaskRemovalReason(task, tasks) {
  if (!task) return '任务不存在。';
  if (task.status !== 'queued' && !isHistoryTask(task)) return '仅支持删除未执行任务或清理已结束的历史任务。';
  if (task.worktree) return '请先在交付中心处理并清理该任务的 Worktree。';
  if (tasks.some(candidate => candidate !== task && getTaskReferenceIds(candidate).includes(task.id))) {
    return '仍有任务依赖或引用此任务，不能单独删除。';
  }
  return '';
}

function getHistoryCleanupTasks(tasks) {
  const candidates = new Map(tasks.filter(task => isHistoryTask(task) && !task.worktree).map(task => [task.id, task]));
  const retainedTasks = tasks.filter(task => !candidates.has(task.id));
  // Retaining a task also retains its transitive dependencies and collaboration sources.
  for (const task of retainedTasks) {
    for (const identifier of getTaskReferenceIds(task)) {
      const dependency = candidates.get(identifier);
      if (!dependency) continue;
      candidates.delete(identifier);
      retainedTasks.push(dependency);
    }
  }
  return tasks.filter(task => candidates.has(task.id));
}

function getQueueEligibility(task, tasks, now) {
  if (task.status === 'cooling_down' && task.cooldownUntil > now) return { waiting: true };
  if (!['queued', 'cooling_down'].includes(task.status)) return {};
  const baseRefs = [];
  for (const identifier of dependencyIds(task)) {
    const dependency = tasks instanceof Map ? tasks.get(identifier) : tasks.find(candidate => candidate.id === identifier);
    if (!dependency?.commitSha || !['ready_for_review', 'approved', 'published', 'merged'].includes(dependency.status)) {
      return { blocked: true };
    }
    baseRefs.push(dependency.commitSha);
  }
  if (!baseRefs.length) return { ready: true };
  return baseRefs.length === 1 ? { ready: true, baseRef: baseRefs[0] } : { ready: true, baseRefs };
}

function recoverInterruptedTasks(tasks) {
  return tasks.map(task => ['running', 'verifying'].includes(task.status) ? {
    ...task, status: 'needs_human', reason: '应用退出或异常中断。请检查 Worktree，确认后重新入队。',
  } : task);
}

function checkDependencies(tasks) {
  const index = new Map(tasks.map(task => [task.id, task]));
  const resolved = new Set();
  const visiting = new Set();
  function visit(task) {
    if (resolved.has(task.id) || !['queued', 'cooling_down'].includes(task.status)) return '';
    if (visiting.has(task.id)) return `任务 ${task.id} 存在循环依赖`;
    visiting.add(task.id);
    for (const identifier of dependencyIds(task)) {
      const dependency = index.get(identifier);
      if (!dependency || dependency.status === 'discarded') return `任务 ${task.id} 的前置任务不存在或已丢弃`;
      const error = visit(dependency);
      if (error) return error;
    }
    visiting.delete(task.id);
    resolved.add(task.id);
    return '';
  }
  for (const task of tasks) {
    const error = visit(task);
    if (error) return error;
  }
  return '';
}

const localShift = {
  getDeadline, dependencyIds, isHistoryTask, getTaskRemovalReason, getHistoryCleanupTasks,
  getQueueEligibility, recoverInterruptedTasks, checkDependencies,
};
if (typeof module !== 'undefined') module.exports = localShift;
