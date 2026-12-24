'use strict';

const { isDeepStrictEqual } = require('node:util');
const { assertPolicyCurrent } = require('./team-store');
const { getDeadline } = require('./renderer/local-shift');

function createDispatchGuard(now = Date.now) {
  let prepared;
  let queue;
  let stopTime;
  let deadline;
  let allowedTasks;
  const runningTasks = new Set();

  function prepare(config) {
    if (runningTasks.size) throw new Error('上一批次尚未结束');
    prepared = config;
    queue = null;
    stopTime = undefined;
    deadline = Infinity;
  }

  function observeSave(snapshot, taskIds) {
    allowedTasks = taskIds && new Set(taskIds);
    const previousStart = queue?.shiftStartedAt;
    queue = snapshot && prepared && snapshot.selectedRepo === prepared.repoPath
      ? snapshot.repositories[snapshot.selectedRepo].queue : null;
    if (!queue?.shiftActive || (queue.stopTime === stopTime && previousStart === queue.shiftStartedAt)) return;
    // Anchor the initial cutoff to shift start, not to the first completed disk write.
    const anchor = (stopTime === undefined || previousStart !== queue.shiftStartedAt) && Number.isFinite(queue.shiftStartedAt) ? queue.shiftStartedAt : now();
    stopTime = queue.stopTime;
    const cutoff = getDeadline(stopTime, new Date(anchor));
    deadline = Number.isFinite(cutoff) ? cutoff : 0;
  }

  async function run(engine, task, config) {
    const saved = queue?.tasks.find(candidate => candidate.id === task.id);
    if ((allowedTasks && !allowedTasks.has(task.id)) || !queue?.shiftActive || saved?.status !== 'running' || prepared.repoPath !== config.repoPath ||
        saved.provider !== task.runtime || Boolean(saved.verifyOnly) !== Boolean(task.verifyOnly) ||
        (!task.verifyOnly && !prepared.providers.includes(task.runtime))) {
      throw new Error('任务尚未保存或未通过当前仓库的预检');
    }
    if (now() >= deadline) return { deferred: true, reason: '已到停止接单时间，本次未启动 CLI。' };
    if (runningTasks.has(task.id)) throw new Error('请勿重复分发任务');
    if (runningTasks.size >= queue.maxConcurrency) throw new Error('已达并发上限');
    if (task.verifyOnly && (!saved.worktree || saved.worktree.worktreePath !== task.worktree?.worktreePath)) {
      throw new Error('仅重跑门禁必须使用已保存的工作区');
    }
    for (const field of ['roleId', 'roleVersion', 'teamMerge', 'collaborationId', 'parentTaskId']) {
      if (!isDeepStrictEqual(saved[field], task[field])) throw new Error('角色或协作计划与已保存任务不一致。');
    }
    if (saved.roleId && !task.verifyOnly) {
      if (!saved.roleAuthorization) throw new Error('角色任务缺少执行前项目授权。');
      assertPolicyCurrent(engine.userDataDir, saved.roleAuthorization);
      if (task.runtime !== saved.roleAuthorization.provider || task.model !== saved.roleAuthorization.model) throw new Error('实际执行器或模型超出已确认角色授权。');
    }
    runningTasks.add(task.id);
    try {
      return await engine.runLocalTask(task, config);
    } finally {
      runningTasks.delete(task.id);
    }
  }

  function stop() {
    prepared = null;
    queue = null;
  }

  return { prepare, observeSave, run, stop };
}

module.exports = { createDispatchGuard };
