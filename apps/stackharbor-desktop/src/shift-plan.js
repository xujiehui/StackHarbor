'use strict';

const { checkDependencies, dependencyIds, getDeadline } = require('./renderer/local-shift');

function prepareShiftPlan(queue, { selectedTaskIds, schedule } = {}) {
  const index = new Map(queue.tasks.map(task => [task.id, task]));
  if (index.size !== queue.tasks.length) throw new Error('队列中有重复的任务 ID');
  const waiting = queue.tasks.filter(task => ['queued', 'cooling_down'].includes(task.status));
  if (selectedTaskIds !== undefined && (!Array.isArray(selectedTaskIds) || !selectedTaskIds.length ||
      new Set(selectedTaskIds).size !== selectedTaskIds.length)) throw new Error('请选择不重复的待执行任务');
  const selected = new Set(selectedTaskIds ?? waiting.map(task => task.id));
  const tasks = waiting.filter(task => selected.has(task.id));
  if (tasks.length !== selected.size) throw new Error('所选任务不存在或不在等待队列');
  if (selectedTaskIds !== undefined || schedule != null) {
    if (!tasks.length) throw new Error('没有待执行任务');
    const dependencies = new Set();
    for (const task of tasks) {
      for (const identifier of dependencyIds(task)) {
        if (selected.has(identifier)) continue;
        const dependency = index.get(identifier);
        const completed = dependency && ['ready_for_review', 'approved', 'published', 'merged'].includes(dependency.status);
        const hasResult = dependency?.commitSha || ((task.parentTaskId || task.teamMerge) && dependency?.reportOnly && dependency?.artifact);
        if (!completed || !hasResult) {
          throw new Error(`任务 ${task.id} 的前置任务 ${identifier} 未通过，请一并选择或先完成前置任务`);
        }
        dependencies.add(dependency);
      }
    }
    const issue = checkDependencies([...tasks, ...dependencies]);
    if (issue) throw new Error(issue);
  }
  if (schedule == null) return { tasks, index, dates: [] };
  const { mode, startAt, occurrences } = schedule;
  if (!['once', 'night', 'daily', 'weekly'].includes(mode) || !Number.isSafeInteger(startAt) || startAt <= Date.now() ||
      !Number.isInteger(occurrences) || occurrences < 1 || occurrences > 30 ||
      (['once', 'night'].includes(mode) && occurrences !== 1)) throw new Error('计划时间已过或执行次数无效');
  if (occurrences > 1 && tasks.some(task => task.verifyOnly || task.worktree || task.sessionId || task.status !== 'queued')) {
    throw new Error('周期计划仅支持无需复用工作区或会话的排队任务');
  }
  const dates = Array.from({ length: occurrences }, (_, offset) => {
    const date = new Date(startAt);
    if (offset) date.setDate(date.getDate() + offset * (mode === 'weekly' ? 7 : 1));
    if (!Number.isFinite(getDeadline(queue.stopTime, date))) throw new Error('计划时间或截止时间无效');
    return date.getTime();
  });
  return { tasks, index, dates };
}

function appendRound(queue, templates, index) {
  const identifiers = new Map();
  let next = Number.isSafeInteger(queue.nextIdNum) && queue.nextIdNum > 0 ? queue.nextIdNum : 1;
  for (const task of templates) {
    let identifier;
    do {
      if (!Number.isSafeInteger(next + 1)) throw new Error('任务编号超出范围');
      identifier = `T-${String(next++).padStart(2, '0')}`;
    } while (index.has(identifier));
    identifiers.set(task.id, identifier);
  }
  const tasks = templates.map(template => {
    const task = { id: identifiers.get(template.id), status: 'queued', attempt: 0, logs: [], runs: [],
      duration: '—', branch: '', sessionId: '', verify: { test: 'pending', diffGuard: 'pending' }, verifyTail: '', aiSummary: [], diffs: [],
      dependsOn: (template.teamBusinessDependsOn || dependencyIds(template)).map(identifier => identifiers.get(identifier) ?? identifier) };
    for (const field of ['title', 'prompt', 'provider', 'model', 'timeoutMin', 'retries', 'feedback', 'verifyCmd',
      'developmentRules', 'projectContext', 'requirementId', 'requirementVersion', 'conversationId', 'plannedFiles', 'acceptanceCriteria',
      'roleId', 'roleVersion', 'roleAuthorization', 'reportOnly', 'teamPlan', 'modelExplicit', 'roleProviderExplicit']) {
      if (Object.hasOwn(template, field)) task[field] = structuredClone(template[field]);
    }
    return task;
  });
  queue.nextIdNum = next;
  for (const task of tasks) { index.set(task.id, task); queue.tasks.push(task); }
  return tasks;
}

module.exports = { prepareShiftPlan, appendRound };
