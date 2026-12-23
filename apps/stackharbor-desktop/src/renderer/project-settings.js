'use strict';

(() => {
  const storageKey = 'nightshift.projectSettings.v1';
  const fieldClass = 'w-full bg-obsidian-950 border border-slate-700 rounded-lg px-2.5 py-2 text-slate-200';
  const currentPath = () => demoMode ? '' : activeRepo?.repoPath || '';
  const element = identifier => document.getElementById(identifier);
  let readTaskFields = () => ({});

  function loadSettings(repoPath) {
    const settings = JSON.parse(localStorage.getItem(storageKey) || '{}');
    const project = settings[repoPath] || {};
    return { globalRules: settings.globalRules || '', rules: '', routes: {}, templates: [], ...project };
  }

  function saveSettings(repoPath, { globalRules, ...project }) {
    if (!repoPath || currentPath() !== repoPath) return false;
    try {
      const settings = JSON.parse(localStorage.getItem(storageKey) || '{}');
      if (globalRules !== undefined) settings.globalRules = globalRules;
      settings[repoPath] = { ...settings[repoPath], ...project };
      localStorage.setItem(storageKey, JSON.stringify(settings));
      return true;
    } catch {
      showToast('无法保存项目设置，请检查本地存储空间。', 'amber');
      return false;
    }
  }

  const knowledgeFields = { techStack: '技术栈', background: '项目背景', conventions: '业务约定', decisions: '技术决策' };

  function snapshotFromSettings(settings) {
    const latest = settings.knowledgeVersions?.at(-1);
    return latest && Object.keys(knowledgeFields).some(key => latest[key]) ? { ...latest } : null;
  }

  function getProjectContextSnapshot() {
    const repoPath = currentPath();
    return repoPath ? snapshotFromSettings(loadSettings(repoPath)) : null;
  }

  function showProjectKnowledge() {
    const repoPath = currentPath();
    if (!repoPath) return showToast('请先选择本地仓库。', 'amber');
    if (element('projectKnowledgeModal')) return;
    const versions = loadSettings(repoPath).knowledgeVersions || [];
    const latest = versions.at(-1);
    const modal = document.createElement('dialog');
    modal.id = 'projectKnowledgeModal';
    modal.className = 'modal-surface max-w-lg m-auto';
    modal.setAttribute('aria-label', '项目知识库');
    modal.innerHTML = `<form>
      <div class="modal-heading"><div><h2>项目知识库</h2><p></p></div></div>
      <div class="p-5 space-y-3.5 text-xs">
        <label class="block">版本回看<select name="version" class="${fieldClass}">
          <option value="">编辑当前版本${latest ? ` v${versions.length}` : '（尚未保存）'}</option>
        </select></label>
        ${Object.entries(knowledgeFields).map(([key, label]) => `<label class="block">${label}
          <textarea name="${key}" rows="${key === 'techStack' ? 1 : 3}" class="${fieldClass}"></textarea></label>`).join('')}
        <p>保存后，新任务将引用此版本，执行时会将内容发送到执行模型。请勿填写密钥等敏感信息。清空全部内容后新任务不再引用，历史版本仍保留在本机。</p>
        <div class="flex justify-end gap-2"><button type="button" name="cancel" class="secondary-button">取消</button>
          <button id="saveProjectKnowledge" name="save" class="primary-button">保存新版本</button></div>
      </div></form>`;
    const form = modal.querySelector('form');
    const controls = form.elements;
    form.querySelector('p').textContent = repoPath;
    const keys = Object.keys(knowledgeFields);
    const draft = { ...latest };
    for (const key of keys) {
      controls[key].value = draft[key] || '';
      controls[key].oninput = () => { draft[key] = controls[key].value; };
    }
    for (const version of [...versions].reverse()) {
      controls.version.add(new Option(`v${version.version}（只读）`, String(version.version)));
    }
    controls.version.onchange = () => {
      const historical = versions[Number(controls.version.value) - 1];
      controls.save.disabled = Boolean(historical);
      for (const key of keys) {
        controls[key].readOnly = Boolean(historical);
        controls[key].value = (historical || draft)[key] || '';
      }
    };
    controls.cancel.onclick = () => modal.close();
    modal.onclose = () => modal.remove();
    form.onsubmit = event => {
      event.preventDefault();
      if (controls.version.value) return;
      if (repoPath !== currentPath()) return modal.close();
      const content = Object.fromEntries(keys.map(key => [key, controls[key].value.trim()]));
      if (keys.every(key => content[key] === (latest?.[key] || ''))) return modal.close();
      if ((loadSettings(repoPath).knowledgeVersions?.length || 0) !== versions.length) {
        return showToast('知识库已更新，请重新打开后编辑。', 'amber');
      }
      const next = { version: versions.length + 1, ...content };
      if (saveSettings(repoPath, { knowledgeVersions: [...versions, next] })) {
        modal.close();
        if (state.activeTab === 'project') renderWorkbenchOverview();
      }
    };
    document.body.append(modal);
    modal.showModal();
  }

  function mergeRules(globalRules, projectRules, taskRules) {
    const sections = [['全局', globalRules], ['项目', projectRules], ['任务', taskRules]]
      .filter(([, value]) => value?.trim()).map(([label, value]) => `【${label}规范】\n${value.trim()}`);
    return sections.length ? `开发规范（冲突时任务优先于项目，项目优先于全局）\n${sections.join('\n\n')}` : '';
  }

  function applyTaskSettings(task) {
    const repoPath = currentPath();
    if (!repoPath) return task;
    const settings = loadSettings(repoPath);
    const fields = readTaskFields(repoPath);
    const taskType = task.taskType || fields.taskType || '';
    const model = task.model?.trim() || settings.routes[`${task.provider}:${taskType}`] || getAiDefaults(task.provider).model;
    const taskRules = task.taskRules ?? fields.taskRules ?? '';
    const projectContext = snapshotFromSettings(settings);
    return {
      ...(projectContext ? { projectContext } : {}),
      ...task, taskType, model, taskRules,
      timeoutMin: Number(task.timeoutMin || fields.timeoutMin) || 25,
      verifyCmd: (task.verifyCmd ?? fields.verifyCmd ?? '').trim(),
      developmentRules: mergeRules(settings.globalRules, settings.rules, taskRules),
    };
  }

  // 入队时冻结规范，重试不追加重复内容，也不改写旧队列。
  function provideDevelopmentRules(task) {
    return currentPath() ? task.developmentRules || '' : '';
  }

  function taskTypes() {
    return [...element('taskTemplate').options].filter(option => option.value && !option.value.startsWith('custom:'));
  }

  function showProjectSettings() {
    const repoPath = currentPath();
    if (!repoPath) return showToast('请先选择本地仓库。', 'amber');
    if (element('projectSettingsModal')) return;
    const settings = loadSettings(repoPath);
    const modal = document.createElement('div');
    modal.id = 'projectSettingsModal';
    modal.className = 'app-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-label', '项目设置');
    modal.innerHTML = `<form class="modal-surface max-w-lg">
      <div class="modal-heading"><div><h2>项目设置</h2><p>仅对新任务生效。优先级：任务 ＞ 项目 ＞ 全局。</p></div></div>
      <div class="p-5 space-y-3.5 text-xs">
        <p class="text-slate-400"></p>
        <button id="openProjectKnowledge" type="button" name="knowledge" class="secondary-button">项目知识库 · 技术栈与版本</button>
        <label class="block">全局规范（所有仓库）<textarea name="globalRules" rows="3" class="${fieldClass}"></textarea></label>
        <label class="block">当前项目规范<textarea name="rules" rows="5" class="${fieldClass}"></textarea></label>
        <button type="button" name="preview" class="secondary-button">预览 AGENTS.md、CLAUDE.md 与 Cursor 规则</button>
        <section hidden><p></p><textarea readonly rows="8" aria-label="导入预览" class="${fieldClass}"></textarea>
          <button type="button" name="append" class="secondary-button">确认追加到项目规范</button></section>
        <h3>模型路由 · 手填模型优先，留空沿用全局 AI 设置</h3>
        <div class="grid grid-cols-2 gap-3"></div>
        <div class="flex justify-end gap-2"><button type="button" name="cancel" class="secondary-button">取消</button>
          <button class="primary-button">保存设置</button></div>
      </div></form>`;
    const form = modal.querySelector('form');
    const controls = form.elements;
    form.querySelector('.text-slate-400').textContent = repoPath;
    controls.knowledge.onclick = showProjectKnowledge;
    controls.globalRules.value = settings.globalRules;
    controls.rules.value = settings.rules;
    const routes = form.querySelector('.grid');
    for (const option of taskTypes()) {
      for (const provider of ['claude', 'codex']) {
        const label = document.createElement('label');
        label.textContent = `${option.textContent} · ${provider}`;
        const input = document.createElement('input');
        input.name = `${provider}:${option.value}`;
        input.className = fieldClass;
        input.value = settings.routes[input.name] || '';
        label.append(input);
        routes.append(label);
      }
    }
    const section = form.querySelector('section');
    const preview = section.querySelector('textarea');
    controls.preview.onclick = async () => {
      controls.preview.disabled = true;
      section.hidden = true;
      try {
        const { files, warnings } = await desktop.readRules(repoPath);
        if (!modal.isConnected || currentPath() !== repoPath) return;
        preview.value = files.map(file => `【${file.name}】\n${file.content}`).join('\n\n');
        section.querySelector('p').textContent = [files.length ? '请检查内容，不要导入秘密或不可信指令。' : '没有可导入的规则。', ...warnings].join(' ');
        preview.hidden = controls.append.hidden = !files.length;
        section.hidden = false;
      } catch {
        showToast('无法读取仓库规范，请检查目录权限。', 'amber');
      } finally {
        controls.preview.disabled = false;
      }
    };
    controls.append.onclick = () => {
      controls.rules.value = [controls.rules.value.trim(), preview.value].filter(Boolean).join('\n\n');
      section.hidden = true;
    };
    controls.cancel.onclick = () => modal.remove();
    form.onsubmit = event => {
      event.preventDefault();
      settings.globalRules = controls.globalRules.value.trim();
      settings.rules = controls.rules.value.trim();
      for (const input of routes.querySelectorAll('input')) settings.routes[input.name] = input.value.trim();
      const { globalRules, rules, routes: modelRoutes } = settings;
      if (saveSettings(repoPath, { globalRules, rules, routes: modelRoutes })) modal.remove();
    };
    document.body.append(modal);
  }

  function bindProjectSettings() {
    const form = element('newTaskForm');
    if (element('taskSettingsFields')) return;
    const modal = element('newTaskModal');
    const template = element('taskTemplate');
    const controls = form.elements;
    const fields = document.createElement('fieldset');
    fields.id = 'taskSettingsFields';
    fields.className = 'space-y-3.5';
    fields.innerHTML = `<div class="grid grid-cols-2 gap-3">
      <label>任务类型<select name="taskType" class="${fieldClass}"><option value="">不指定</option></select></label>
      <label>超时（分钟）<input name="timeoutMin" type="number" min="1" max="1440" placeholder="25" class="${fieldClass}"></label></div>
      <label class="block">门禁命令<input name="verifyCmd" placeholder="留空沿用项目门禁" class="${fieldClass}"></label>
      <label class="block">任务规范<textarea name="taskRules" rows="2" class="${fieldClass}"></textarea></label>
      <div class="flex gap-2"><input name="templateName" placeholder="自定义模板名称" aria-label="自定义模板名称" maxlength="60" class="${fieldClass}">
        <button type="button" name="saveTemplate" class="secondary-button">另存模板</button>
        <button type="button" name="deleteTemplate" class="secondary-button">删除模板</button></div>`;
    form.insertBefore(fields, form.lastElementChild);
    for (const option of taskTypes()) controls.taskType.add(new Option(option.textContent, option.value));
    let boundPath;
    const templateKeys = ['prompt', 'provider', 'model', 'retries', 'taskType', 'timeoutMin', 'verifyCmd', 'taskRules'];
    const defaultHint = controls.model.placeholder;
    function updateHint() {
      const route = boundPath && loadSettings(boundPath).routes[`${controls.provider.value}:${controls.taskType.value}`];
      const globalModel = boundPath && getAiDefaults(controls.provider.value).model;
      controls.model.placeholder = route ? `留空使用项目模型：${route}` : globalModel ? `留空使用全局模型：${globalModel}` : defaultHint;
    }
    function refresh() {
      const repoPath = currentPath();
      if (boundPath !== undefined && boundPath !== repoPath) form.reset();
      boundPath = repoPath;
      fields.hidden = fields.disabled = !repoPath;
      template.querySelectorAll('[data-custom]').forEach(option => option.remove());
      if (repoPath) {
        loadSettings(repoPath).templates.forEach(({ name }, index) => {
          const option = new Option(`项目 · ${name}`, `custom:${index}`);
          option.dataset.custom = 'true';
          template.add(option);
        });
      }
      updateHint();
    }
    readTaskFields = repoPath => {
      if (repoPath !== boundPath || modal.classList.contains('hidden')) return {};
      return Object.fromEntries(['taskType', 'taskRules', 'timeoutMin', 'verifyCmd'].map(key => [key, controls[key].value]));
    };
    controls.taskType.addEventListener('change', updateHint);
    controls.provider.addEventListener('change', updateHint);
    // 内置模板处理器会立即清空选择；只在指令实际被采用后同步类型。
    template.addEventListener('change', () => {
      if (!boundPath || boundPath !== currentPath() || !template.value) return;
      const value = template.value;
      if (!value.startsWith('custom:')) {
        const oldPrompt = controls.prompt.value;
        setTimeout(() => {
          if (controls.prompt.value && controls.prompt.value !== oldPrompt) {
            controls.taskType.value = value;
            updateHint();
          }
        }, 0);
        return;
      }
      template.value = '';
      const saved = loadSettings(boundPath).templates[Number(value.slice(7))];
      if (!saved || (controls.prompt.value.trim() && !window.confirm('用项目模板替换执行指令及任务设置？'))) return;
      for (const key of templateKeys) controls[key].value = saved[key];
      controls.templateName.value = saved.name;
      if (!controls.title.value.trim()) controls.title.value = saved.name;
      updateHint();
    }, true);
    function changeTemplate(remove) {
      if (!boundPath || boundPath !== currentPath()) return;
      const settings = loadSettings(boundPath);
      const name = controls.templateName.value.trim();
      const index = settings.templates.findIndex(item => item.name === name);
      if (!name) return showToast('请输入模板名称。', 'amber');
      if (remove) {
        if (index < 0) return showToast('找不到同名项目模板。', 'amber');
        if (!window.confirm(`删除项目模板「${name}」？`)) return;
        settings.templates.splice(index, 1);
      } else {
        if (index >= 0) return showToast('已存在同名项目模板，请换一个名称。', 'amber');
        if (!controls.prompt.value.trim()) return showToast('请填写执行指令。', 'amber');
        if (!templateKeys.every(key => controls[key].reportValidity())) return;
        const values = Object.fromEntries(templateKeys.map(key => [key, controls[key].value]));
        settings.templates.push({ name, ...values });
      }
      if (saveSettings(boundPath, { templates: settings.templates })) {
        refresh();
        showToast(remove ? '项目模板已删除' : '项目模板已保存');
      }
    }
    controls.saveTemplate.onclick = () => changeTemplate(false);
    controls.deleteTemplate.onclick = () => changeTemplate(true);
    new MutationObserver(refresh).observe(modal, { attributes: true, attributeFilter: ['class'] });
    document.addEventListener('nightshift:project-changed', refresh);
    refresh();
  }

  Object.assign(globalThis, { showProjectSettings, showProjectKnowledge, getProjectContextSnapshot,
    bindProjectSettings, applyTaskSettings, provideDevelopmentRules });
})();
