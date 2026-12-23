'use strict';

async function showWorktreeManager() {
  if (!desktop || !activeRepo || demoMode) return showToast('请先选择本地仓库', 'amber');
  if (document.getElementById('worktreeManager')) return;
  const { repoPath } = activeRepo;
  const previousFocus = document.activeElement;
  function append(parent, tag, className, text = '') {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = text;
    parent.append(element);
    return element;
  }

  const modal = append(document.body, 'div', 'app-modal');
  modal.id = 'worktreeManager';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', 'Worktree 管理');
  const surface = append(modal, 'div', 'modal-surface max-w-lg');
  const heading = append(surface, 'div', 'modal-heading');
  const title = append(heading, 'div', 'min-w-0');
  append(title, 'h2', '', 'Worktree 管理');
  append(title, 'p', 'truncate', repoPath).title = repoPath;
  const close = append(heading, 'button', 'modal-close', '×');
  close.setAttribute('aria-label', '关闭');
  close.addEventListener('click', () => {
    modal.remove();
    previousFocus?.focus();
  });
  modal.addEventListener('keydown', event => {
    if (event.key === 'Escape') close.click();
  });
  close.focus();
  const list = append(surface, 'div', 'p-5 space-y-3 text-xs', '正在统计磁盘占用…');

  function matchingTask(entry) {
    if (activeRepo?.repoPath !== repoPath || entry.orphan || !entry.canCleanup) return null;
    return state.tasks.find(task => task.id === entry.taskId && task.status === 'merged' &&
      task.worktree?.worktreePath === entry.worktree.worktreePath &&
      task.worktree.branchName === entry.worktree.branchName && task.worktree.baseSha === entry.worktree.baseSha &&
      task.commitSha === entry.commitSha && task.baseBranch === entry.baseBranch);
  }

  function renderEntry(entry) {
    const row = append(list, 'section', 'rounded-lg border border-slate-700 p-3 space-y-2');
    append(row, 'h3', 'font-semibold', entry.orphan ? '孤立 Worktree' : `#${entry.taskId} ${entry.taskTitle || ''}`);
    append(row, 'p', 'text-slate-400 truncate', entry.worktree.branchName).title = entry.worktree.worktreePath;
    const size = Number.isFinite(entry.sizeBytes) ? `${(entry.sizeBytes / 1048576).toLocaleString(undefined, { maximumFractionDigits: 3 })} MiB` : '占用未知';
    const time = entry.modifiedAt == null ? '未知' : new Date(entry.modifiedAt).toLocaleString();
    append(row, 'p', 'text-slate-400', `${size} · 目录修改时间：${time}`);
    append(row, 'p', 'text-slate-400', entry.reason);
    const actions = append(row, 'div', 'flex gap-2');
    const open = append(actions, 'button', 'secondary-button', '打开');
    open.disabled = !entry.canOpen;
    open.addEventListener('click', async () => {
      try {
        const error = await desktop.openWorktree(repoPath, entry.worktree);
        if (error) throw new Error(error);
      } catch (error) {
        showToast(error.message, 'rose');
      }
    });
    if (!matchingTask(entry)) return;
    const cleanup = append(actions, 'button', 'primary-button danger-button', '清理');
    cleanup.addEventListener('click', async () => {
      const task = matchingTask(entry);
      if (!task || localActionId) return;
      cleanup.disabled = true;
      await runReviewAction(task, async () => {
        const result = await desktop.reviewTask(task.id, repoPath, task.worktree, task.commitSha, state.protectedPaths, task.baseBranch, true);
        if (result.canceled) return;
        if (result.worktreeRemoved) task.worktree = null;
        task.reason = result.warning || '';
        showToast(result.warning || '已清理 Worktree', result.warning ? 'amber' : 'emerald');
      });
      if (modal.isConnected) await refresh();
    });
  }

  async function refresh() {
    try {
      const entries = await desktop.listWorktrees(repoPath);
      list.textContent = entries.length ? '' : '当前仓库没有归栈 Worktree';
      entries.forEach(renderEntry);
    } catch (error) {
      list.textContent = `读取失败：${error.message}`;
    }
  }
  await refresh();
}
