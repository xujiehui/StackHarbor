'use strict';

async function inspectRecovery(engine, repoPath, task) {
  if (engine.activeRuns?.has(task?.id)) return { safe: false, message: '该任务正在执行' };
  if (task?.processInfo != null) {
    const { pid, pgid } = task.processInfo;
    if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff || pgid !== pid) {
      return { safe: false, message: '无法确认原进程组，请人工检查后再恢复' };
    }
    // 信号 0 仅探测；组长退出后，子进程仍可能留在原进程组中。
    for (const target of [-pgid, pid]) {
      try {
        process.kill(target, 0);
        return { safe: false, message: `原进程或进程组 ${pgid} 仍存在，请人工检查` };
      } catch (error) {
        if (error.code !== 'ESRCH') return { safe: false, message: `无法确认进程组 ${pgid} 是否退出，请人工检查` };
      }
    }
  }
  if (!task?.worktree) return { safe: false, message: '没有可恢复的 Worktree' };
  try {
    engine.getWorktreePath(repoPath, task.worktree);
    return { safe: true, message: '未发现已记录的残留进程，Worktree 检查通过' };
  } catch (error) {
    return { safe: false, message: `Worktree 检查失败：${error.message}` };
  }
}

module.exports = { inspectRecovery };
