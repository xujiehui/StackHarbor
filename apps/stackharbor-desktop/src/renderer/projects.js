'use strict';

function listProjects(query, favoritesOnly, group) {
  const keyword = query.trim().toLowerCase();
  const timestamp = value => Number(value) || Date.parse(value) || 0;
  return Object.values(repositories).filter(profile => {
    const { name, repoPath, branch } = profile.repo;
    return (!favoritesOnly || profile.favorite) && (!group || group === profile.group) &&
      [name, repoPath, branch, profile.group].some(value => value?.toLowerCase().includes(keyword));
  }).sort((first, second) => timestamp(second.lastVisitedAt) - timestamp(first.lastVisitedAt));
}

function requireIdleProjects() {
  if (!modeReady || startingShift || stoppingLocal || backgroundActive || state.shiftActive || inFlight.size || localActionId) {
    throw new Error('请先结束当前批次及当前操作。');
  }
  if (loadFailed || lastSaveFailed) throw new Error('请先解决本地存储问题。');
}

async function inspectProjects(repoPaths) {
  requireIdleProjects();
  if (switchingRepo) throw new Error('正在切换项目。');
  switchingRepo = true;
  try {
    for (const repoPath of repoPaths) {
      const profile = repositories[repoPath];
      const result = await desktop.inspectProject(repoPath);
      requireIdleProjects();
      if (!result.valid || result.repoPath !== repoPath || !profile || repositories[repoPath] !== profile) {
        throw new Error(result.error || '仓库路径或项目状态发生变化，请重新选择。');
      }
      if (!result.branch || result.branch === 'HEAD' || result.branch !== profile.repo.branch) {
        throw new Error(`${profile.repo.name} 分支已变化，请切回 ${profile.repo.branch} 或重新选择本地仓库。`);
      }
    }
  } finally {
    switchingRepo = false;
  }
}

async function switchProject(repoPath) {
  await inspectProjects([repoPath]);
  requireIdleProjects();
  const profile = repositories[repoPath];
  const previous = { activeRepo, state, demoMode, visited: profile.lastVisitedAt, tab: profile.queue.activeTab };
  switchingRepo = true;
  try {
    activeRepo = profile.repo;
    state = profile.queue;
    state.activeTab = 'queue';
    demoMode = false;
    profile.lastVisitedAt = Date.now();
    if (!await persistState()) throw new Error('未能保存项目切换。');
  } catch (error) {
    if (state === profile.queue) {
      profile.lastVisitedAt = previous.visited;
      state.activeTab = previous.tab;
      ({ activeRepo, state, demoMode } = previous);
    }
    throw error;
  } finally {
    switchingRepo = false;
    document.getElementById('protectedPathInput').hidden = true;
    updateModeControls();
    renderAll();
  }
}

async function scheduleProjects(selection, limit) {
  const repoPaths = [...selection];
  if (!repoPaths.length || ![1, 2, 3].includes(limit)) throw new Error('请选择项目和有效的并发上限。');
  await inspectProjects(repoPaths);
  requireIdleProjects();
  return await startProjectBatch(repoPaths, limit);
}

function showProjects() {
  if (!desktop || !activeRepo) return showToast('请先选择本地仓库。', 'amber');
  if (document.getElementById('projectsModal')) return;
  const selection = new Set();
  const storageKey = 'nightshift.projectBatchConcurrency.v1';
  const modal = document.createElement('div');
  modal.id = 'projectsModal';
  modal.className = 'app-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', '项目管理');
  modal.innerHTML = `<section class="modal-surface max-w-2xl">
    <div class="modal-heading"><div><h2>项目管理</h2><p>按最近访问排序 · 每个项目保留独立队列和设置</p></div>
      <button class="secondary-button" id="closeProjects">关闭</button></div>
    <fieldset class="p-5 space-y-3 text-xs">
      <div class="flex items-center gap-3"><input type="search" placeholder="搜索名称、路径、分支或分组" class="flex-1 bg-obsidian-950 rounded-lg p-2">
        <select aria-label="筛选分组" class="bg-obsidian-950"></select><label><input type="checkbox"> 仅收藏</label></div>
      <div class="space-y-3 overflow-y-auto" style="max-height:45vh"></div>
      <p>按勾选顺序逐仓执行，仅选择可信仓库。全局上限不会修改各项目配置。</p>
      <output class="block break-all"></output>
      <div class="flex items-center justify-end gap-3"><label>全局并发上限 <select class="bg-obsidian-950" id="batchLimit"><option>1</option><option>2</option><option>3</option></select></label>
        <button class="primary-button" id="startBatch">开始批量执行</button></div>
    </fieldset><p role="alert" class="text-xs text-rose-400 px-5"></p></section>`;
  const get = selector => modal.querySelector(selector);
  const search = get('input[type=search]');
  const favorites = get('input[type=checkbox]');
  const groups = get('select');
  const limit = get('#batchLimit');
  const list = get('.overflow-y-auto');
  const controls = get('fieldset');
  const message = get('[role=alert]');
  const start = get('#startBatch');
  limit.value = '2';
  try {
    const saved = localStorage.getItem(storageKey);
    if (['1', '2', '3'].includes(saved)) limit.value = saved;
  } catch { message.textContent = '无法读取并发设置，使用默认值。'; }
  limit.onchange = () => {
    try { localStorage.setItem(storageKey, limit.value); }
    catch { message.textContent = '本次设置仅在当前窗口有效。'; }
  };

  async function run(action) {
    if (controls.disabled) return;
    controls.disabled = true;
    message.textContent = '';
    try {
      requireIdleProjects();
      if (switchingRepo) throw new Error('正在切换项目。');
      await action();
    } catch (error) {
      message.textContent = error.message;
    } finally {
      controls.disabled = false;
    }
  }

  function edit(profile, key, value) {
    return run(async () => {
      if (repositories[profile.repo.repoPath] !== profile) throw new Error('项目已更新，请重新打开。');
      const previous = profile[key];
      profile[key] = value;
      try {
        if (!await persistState()) throw new Error('项目设置保存失败。');
      } catch (error) {
        profile[key] = previous;
        throw error;
      } finally { render(); }
    });
  }

  function updateSelection() {
    start.disabled = !selection.size;
    get('output').textContent = [...selection].join(' → ');
  }

  function render() {
    const filter = groups.value;
    const names = new Set(Object.values(repositories).map(profile => profile.group).filter(Boolean));
    groups.replaceChildren(new Option('全部分组', ''), ...Array.from(names, name => new Option(name, name)));
    if (names.has(filter)) groups.value = filter;
    list.replaceChildren();
    for (const profile of listProjects(search.value, favorites.checked, groups.value)) {
      const { name, repoPath, branch } = profile.repo;
      const row = document.createElement('div');
      row.className = 'flex items-center gap-2';
      row.innerHTML = `<input type="checkbox"><div class="flex-1 min-w-0"><strong></strong><p class="break-all text-slate-400"></p></div>
        <input type="text" maxlength="32" placeholder="未分组" class="bg-obsidian-950 rounded-lg p-2 w-24">
        <button class="secondary-button"></button><button class="secondary-button">切换</button>`;
      const [check, group] = row.querySelectorAll('input');
      const [favorite, open] = row.querySelectorAll('button');
      const queued = profile.queue.tasks.filter(task => task.status === 'queued').length;
      row.querySelector('strong').textContent = `${name} · ${branch} · ${queued} 待执行`;
      row.querySelector('p').textContent = repoPath;
      check.setAttribute('aria-label', `加入执行批次 ${repoPath}`);
      check.checked = selection.has(repoPath);
      check.disabled = !queued;
      check.onchange = () => {
        if (check.checked) selection.add(repoPath);
        else selection.delete(repoPath);
        updateSelection();
      };
      group.setAttribute('aria-label', `${name} 分组`);
      group.value = profile.group || '';
      group.onchange = () => edit(profile, 'group', group.value.trim());
      favorite.textContent = profile.favorite ? '★ 已收藏' : '☆ 收藏';
      favorite.onclick = () => edit(profile, 'favorite', !profile.favorite);
      open.disabled = activeRepo?.repoPath === repoPath;
      if (open.disabled) open.textContent = '当前';
      open.onclick = () => run(async () => { await switchProject(repoPath); modal.remove(); });
      list.append(row);
    }
    if (!list.childElementCount) list.textContent = '没有匹配的项目。';
    updateSelection();
  }

  search.oninput = favorites.onchange = groups.onchange = render;
  get('#closeProjects').onclick = () => { if (!controls.disabled) modal.remove(); };
  start.onclick = () => run(async () => {
    if (await scheduleProjects(selection, Number(limit.value)) !== false) modal.remove();
  });
  document.body.append(modal);
  render();
  search.focus();
}
