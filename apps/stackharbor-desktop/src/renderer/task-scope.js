'use strict';

function bindTaskScope() {
  const prompt = document.getElementById('newTaskPrompt');
  if (!prompt || document.getElementById('plannedFiles')) return;
  const fields = document.createElement('div');
  fields.className = 'grid grid-cols-2 gap-3';
  for (const [name, title, hint] of [
    ['plannedFiles', '计划文件（每行一个）', '仓库相对路径，如 src/app.js'],
    ['acceptanceCriteria', '验收清单（每行一项）', '例如：重复提交只保存一次'],
  ]) {
    const label = document.createElement('label');
    label.className = 'block text-slate-400';
    label.textContent = title;
    const field = document.createElement('textarea');
    field.id = field.name = name;
    field.rows = 2;
    field.placeholder = hint;
    field.className = prompt.className;
    label.append(field);
    fields.append(label);
  }
  prompt.parentElement.after(fields);
}

function normalizeScopePath(path) {
  if (typeof path !== 'string' || /^(?:[\\/]|[a-z]:)/i.test(path.trim()) || path.includes('\0')) return '';
  const parts = [];
  for (const part of path.trim().replaceAll('\\', '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && !parts.length) return '';
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

function applyTaskScope(task) {
  if (document.getElementById('newTaskModal')?.classList?.contains('hidden')) return task;
  const lines = name => (document.getElementById(name)?.value || '').split('\n').map(line => line.trim()).filter(Boolean);
  const plannedFiles = [...new Set(lines('plannedFiles').map(normalizeScopePath).filter(Boolean))];
  const acceptanceCriteria = lines('acceptanceCriteria');
  if (!plannedFiles.length && !acceptanceCriteria.length) return task;
  const sections = [task.prompt];
  if (plannedFiles.length) sections.push(`计划文件：\n${plannedFiles.join('\n')}`);
  if (acceptanceCriteria.length) {
    sections.push(`验收清单：\n${acceptanceCriteria.map((item, index) => `${index + 1}. ${item}`).join('\n')}\n请在最终摘要中每项单独一行，以 [验收1]、[验收2] 等开头，列出实际代码位置、测试结果或截图路径；无证据请写“无证据”。`);
  }
  return { ...task, plannedFiles, acceptanceCriteria, prompt: sections.join('\n\n') };
}

const liveScopes = new WeakMap();
let scopePending = null;
let nextScopePoll = 0;
let scopeWarnings = new Set();

function pollActiveScopes() {
  if (scopePending) return scopePending;
  const repo = activeRepo;
  const runs = [...inFlight.values()].filter(run => run.task?.worktree);
  if (!repo?.repoPath || !runs.length || Date.now() < nextScopePoll) return;
  nextScopePoll = Date.now() + 5000;
  scopePending = Promise.all(runs.map(async run => {
    const { task } = run;
    const { id, worktree } = task;
    try {
      const files = await desktop.readActiveScope(repo.repoPath, id, worktree);
      if (activeRepo === repo && inFlight.get(id) === run && run.task === task && task.worktree === worktree && Array.isArray(files)) {
        liveScopes.set(run, { worktree, files });
      }
    } catch {
      // 任务结束或 Git 短暂不可读时保留上次有效范围。
    }
  })).then(() => {
    if (activeRepo !== repo) return;
    const tasks = [...inFlight.values()].map(run => run.task).filter(Boolean);
    const warnings = new Set();
    for (const [index, task] of tasks.entries()) {
      for (const other of tasks.slice(index + 1)) {
        const files = scopeOverlap(task, other);
        if (!files.length) continue;
        const message = `在途任务 #${task.id} 与 #${other.id} 文件重叠：${files.slice(0, 3).join('、')}。当前任务继续，相关新任务暂缓执行。`;
        warnings.add(message);
        if (!scopeWarnings.has(message)) showToast(message, 'amber');
      }
    }
    scopeWarnings = warnings;
  }).finally(() => { scopePending = null; });
  return scopePending;
}

function taskScopePaths(task) {
  const run = typeof inFlight !== 'undefined' && inFlight.get(task.id);
  const scope = run?.task === task && liveScopes.get(run);
  const files = scope && scope.worktree === task.worktree ? scope.files : [];
  return [...new Set([...files, ...(task.plannedFiles || []), ...(task.changedFiles || []),
    ...(task.diffs || []).map(diff => diff.file)].filter(Boolean).map(normalizeScopePath).filter(Boolean))];
}

function scopeOverlap(task, other) {
  if (task === other || (task.id != null && task.id === other.id)) return [];
  const paths = taskScopePaths(other);
  return taskScopePaths(task).filter(file => paths.some(path =>
    path === file || path.startsWith(`${file}/`) || file.startsWith(`${path}/`)));
}

function hasScopeConflict(task, activeTasks) {
  return activeTasks.some(other => scopeOverlap(task, other).length > 0);
}

function acceptanceRows(task) {
  const summary = (task.aiSummary || []).join('\n').split('\n');
  return (task.acceptanceCriteria || []).map((criterion, index) => {
    const marker = `[验收${index + 1}]`;
    const reported = summary.map(line => line.trim()).find(line => line.startsWith(marker))?.slice(marker.length).trim();
    const files = (task.diffs || []).filter(diff => !diff.protectedHit && diff.file &&
      (criterion.includes(diff.file) || reported?.includes(diff.file))).map(diff => diff.file);
    const evidence = [];
    if (files.length) evidence.push(`变更文件：${files.join('、')}`);
    if (reported && reported !== '无证据') evidence.push(`模型自述（未核实）：${reported}`);
    return `${index + 1}. ${criterion} · 待人工确认\n${evidence.join('\n') || '暂无对应证据'}`;
  });
}

async function renderTaskScope(task) {
  const detail = document.getElementById('triageDetail');
  detail.querySelector('#taskScopeReview')?.remove();
  const panel = document.createElement('section');
  panel.id = 'taskScopeReview';
  panel.className = 'p-4 border-b border-slate-800 text-xs space-y-2 whitespace-pre-wrap break-words text-slate-400';
  const add = text => {
    const line = document.createElement('p');
    line.textContent = text;
    panel.append(line);
    return line;
  };
  if (task.plannedFiles?.length) add(`计划文件：${task.plannedFiles.join('、')}`);
  for (const other of state.tasks) {
    if (['discarded', 'merged', 'approved'].includes(other.status)) continue;
    const files = scopeOverlap(task, other);
    if (files.length) add(`与 #${other.id} 计划或实际文件重叠：${files.join('、')}`).className = 'text-amber-300';
  }
  const rows = acceptanceRows(task);
  if (rows.length) {
    add('逐项验收').className = 'font-semibold text-slate-100';
    rows.forEach(add);
  }
  const repoPath = activeRepo?.repoPath;
  const preview = repoPath && task.commitSha && task.baseBranch ? add('正在预判快进合并…') : null;
  if (!panel.childElementCount) return;
  detail.firstElementChild.after(panel);
  if (!preview) return;
  try {
    const result = await desktop.previewMerge(repoPath, task.baseBranch, task.commitSha);
    preview.textContent = `合并预判：${result.message}`;
    if (!result.ok) preview.className = 'text-amber-300';
  } catch {
    preview.textContent = '合并预判不可用，待人工确认';
  }
}

if (typeof module !== 'undefined') module.exports = { applyTaskScope, hasScopeConflict, pollActiveScopes, acceptanceRows, renderTaskScope };
