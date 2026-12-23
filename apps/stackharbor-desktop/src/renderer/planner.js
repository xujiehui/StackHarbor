'use strict';

;(function () {
  function splitRequirements(source) {
    const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const marker = /^(?:[-*+]|\d+[.)、])\s+/;
    const listed = lines.some(line => marker.test(line));
    const titles = lines.filter(line => !listed || marker.test(line))
      .map(line => line.replace(marker, '').replace(/^#{1,6}\s+/, ''))
      .filter(line => !/^\[x\]/i.test(line))
      .map(line => line.replace(/^\[ \]\s*/, ''));
    return titles.map((title, index) => ({ id: `D${index + 1}`, title, dependsOn: index ? `D${index}` : '' }));
  }

  function dependencies(value) {
    return Array.isArray(value) ? value : value ? [value] : [];
  }

  function compactDependencies(ids) {
    return ids.length > 1 ? ids : ids[0] || '';
  }

  function createGraph(tasks) {
    const byId = new Map(tasks.map(task => [task.id, task]));
    if (byId.size !== tasks.length) throw new Error('任务 ID 重复');
    const ordered = new Map();
    const visiting = new Set();
    function visit(task) {
      if (ordered.has(task)) return ordered.get(task);
      if (visiting.has(task)) throw new Error(`依赖环路：${task.id}`);
      visiting.add(task);
      try {
        let longest = null;
        const parents = dependencies(task.dependsOn).map(id => {
          const parent = byId.get(id);
          if (!parent) throw new Error(`缺少前置：${id}`);
          const result = visit(parent);
          if (!longest || result.minutes > longest.minutes) longest = result;
          return parent;
        });
        const minutes = Number.isFinite(task.estimateMinutes) && parents.every(parent => Number.isFinite(ordered.get(parent).minutes))
          ? (longest?.minutes || 0) + task.estimateMinutes : NaN;
        const result = { parents, minutes, chain: longest ? `${longest.chain} → ${task.id}` : task.id };
        ordered.set(task, result);
        return result;
      } finally { visiting.delete(task); }
    }
    return { visit, ordered };
  }

  function parseDraft(source, strict = false) {
    if (source.length > 100000) throw new Error('输入不能超过 10 万字符');
    const input = source.trim().replace(/^```(?:json|markdown|md)?\s*\n([\s\S]*?)\n```$/i, '$1').trim();
    const data = strict || /^(?:\{|\[(?![ xX]\]))/.test(input) ? JSON.parse(input) : splitRequirements(input);
    if (strict && !Array.isArray(data)) throw new Error('模型必须返回任务数组');
    const rows = Array.isArray(data) ? data : data?.tasks;
    if (!Array.isArray(rows) || !rows.length || rows.length > 100) throw new Error('请提供 1–100 项未完成任务');
    const tasks = rows.map((row, index) => {
      const fail = field => { throw new Error(`第 ${index + 1} 项：${field} 无效`); };
      if (!row || typeof row !== 'object' || Array.isArray(row)) fail('任务');
      if (strict) {
        const fields = ['id', 'title', 'prompt', 'dependsOn', 'provider', 'model', 'estimateMinutes', 'plannedFiles', 'scope', 'risk', 'acceptance'];
        // Legacy drafts may include a budget field; ignore it instead of enforcing it.
        if (Object.keys(row).filter(field => field !== 'budget').length !== fields.length || fields.some(field => !Object.hasOwn(row, field))) fail('模型字段缺失或包含额外字段（禁止执行命令）');
        if (typeof row.model !== 'string') fail('model');
      }
      function text(field, fallback, limit = 1000) {
        const value = row[field] === undefined ? fallback : row[field];
        if (typeof value !== 'string' || value.length > limit || (!value.trim() && fallback !== '')) fail(field);
        return value.trim();
      }
      const id = text('id', `D${index + 1}`, 48);
      const title = text('title', undefined, 200);
      const ids = Array.isArray(row.dependsOn) ? row.dependsOn : dependencies(text('dependsOn', '', 48));
      if (ids.length > 99 || ids.some(value => typeof value !== 'string' || !/^[\w.-]{1,48}$/.test(value)) || new Set(ids).size !== ids.length) fail('dependsOn');
      const dependsOn = compactDependencies(ids);
      const defaults = typeof getAiDefaults === 'function' ? getAiDefaults(row.provider) : { provider: row.provider || 'codex', model: '' };
      const provider = text('provider', defaults.provider);
      const model = row.model === undefined ? defaults.model : text('model', '', 100);
      const { estimateMinutes = 30, plannedFiles = [] } = row;
      if (!/^[\w.-]+$/.test(id)) fail('id');
      if ('dependencies' in row || 'depends_on' in row) fail('请使用 dependsOn');
      if (!['claude', 'codex'].includes(provider)) fail('provider');
      if (model && !/^[a-zA-Z0-9][\w.:/-]*$/.test(model)) fail('model');
      if (!Number.isInteger(estimateMinutes) || estimateMinutes < 1 || estimateMinutes > 1440) fail('estimateMinutes');
      if (!Array.isArray(plannedFiles) || plannedFiles.length > 100 || plannedFiles.some(file =>
        typeof file !== 'string' || !file.trim() || file !== file.trim() || file.length > 512 ||
        /[\\\x00-\x1f]|^\/|^[A-Za-z]:/.test(file) || file.split('/').some(part => !part || part === '.' || part === '..'))) fail('plannedFiles（仓库相对路径数组）');
      return { id, title, prompt: text('prompt', title, 10000), dependsOn, provider, model, estimateMinutes,
        plannedFiles, scope: text('scope', plannedFiles.join('、') || '仅限本项需求相关代码'),
        risk: text('risk', '未评估，执行前需核对影响范围'), acceptance: text('acceptance', `完成「${title}」并通过相关回归测试`) };
    });
    const graph = createGraph(tasks);
    tasks.forEach(graph.visit);
    return [...graph.ordered.keys()];
  }

  function createTasks(drafts, allocate, create) {
    const ids = new Map(drafts.map(task => [task.id, allocate()]));
    return drafts.map(task => create({ ...task, id: ids.get(task.id), dependsOn: compactDependencies(dependencies(task.dependsOn).map(id => ids.get(id))), retries: 2,
      acceptanceCriteria: [task.acceptance],
      prompt: [task.prompt, `范围：${task.scope}`, `风险：${task.risk}`, `验收：${task.acceptance}`,
        task.plannedFiles.length ? `计划文件：${task.plannedFiles.join('、')}` : ''].filter(Boolean).join('\n') }));
  }

  function describeGraph(tasks) {
    const graph = createGraph(tasks);
    const owners = new Map();
    const lines = [];
    let critical = null;
    let unknown = false;
    for (const task of tasks) {
      let description = task.title;
      try {
        const { parents, chain, minutes } = graph.visit(task);
        const edges = parents.length ? `${parents.map(parent => parent.id).join(' + ')} → ` : '';
        description = `${edges}${task.id} · ${task.title}`;
        if (Number.isFinite(task.estimateMinutes)) description += ` · ${task.estimateMinutes} 分钟`;
        if (Number.isFinite(minutes)) {
          if (!critical || critical.minutes < minutes) critical = { chain, minutes };
        } else unknown = true;
        if (task.status === 'queued') for (const parent of parents) {
          if (!['ready_for_review', 'approved', 'published', 'merged'].includes(parent.status)) description += ` · 阻塞：${parent.id} 状态 ${parent.status}`;
          else if (!parent.commitSha) description += ` · 阻塞：${parent.id} 缺少提交`;
        }
        if (parents.length > 1) description += ' · 须有一个前置提交包含所有前置，否则需人工汇合';
      } catch (error) {
        description = `${task.id} · ${task.title} · 阻塞：${error.message}`;
        unknown = true;
      }
      if (task.status) description += ` · ${task.status}${task.reason ? `：${task.reason}` : ''}`;
      lines.push(description);
      for (const file of new Set(Array.isArray(task.plannedFiles) ? task.plannedFiles : [])) {
        if (!owners.has(file)) owners.set(file, []);
        owners.get(file).push(task.id);
      }
    }
    const summary = [critical ? `${unknown ? '已知' : ''}关键路径：${critical.chain} · ${critical.minutes} 分钟（计划值）` : '关键路径耗时未知'];
    for (const [file, ids] of owners) {
      if (ids.length > 1) summary.push(`潜在冲突：${file} · ${ids.join(' / ')}`);
    }
    return { lines, summary: summary.join('\n') };
  }

  function reorderQueue(tasks, task, direction) {
    const queued = tasks.filter(candidate => candidate.status === 'queued');
    const index = queued.indexOf(task);
    const neighbor = queued[index + direction];
    if (index < 0 || !neighbor || Math.abs(direction) !== 1) return false;
    const graph = createGraph(tasks);
    const earlier = direction > 0 ? task : neighbor;
    const later = direction > 0 ? neighbor : task;
    graph.visit(later);
    if (graph.ordered.has(earlier)) throw new Error('不能将后续任务移到前置任务之前');
    graph.visit(earlier);
    const first = tasks.indexOf(task);
    const second = tasks.indexOf(neighbor);
    [tasks[first], tasks[second]] = [neighbor, task];
    return true;
  }

  function confirmAnalysis(requirements, defaults = getAiDefaults()) {
    if (!requirements.trim() || requirements.length > 100000) throw new Error('请输入 1–100000 字符的需求。');
    return window.confirm(`将需求内容发送给 ${defaults.provider === 'codex' ? 'Codex CLI' : 'Claude Code'} 拆解，模型 ${defaults.model || 'CLI 默认'}。请先移除敏感数据。结果将替换当前计划，不会自动入队或执行。确认发送？`);
  }

  function showPlanner() {
    if (!activeRepo) return showToast('请先打开本地仓库。', 'amber');
    const queue = state;
    const defaults = getAiDefaults();
    const dialog = document.createElement('dialog');
    dialog.className = 'bg-obsidian-900 text-slate-200 border border-slate-700 rounded-xl';
    dialog.style.cssText = 'margin:auto;width:min(840px,94vw);max-height:88vh;padding:22px;font-size:13px;line-height:1.7;overflow-wrap:anywhere';
    dialog.innerHTML = `<button style="float:right">关闭</button><strong>任务规划 · 草稿与依赖</strong>
      <p>本地校验不联网。每行一项；Markdown 列表仅取未完成项，默认依次串联。也可输入 JSON 数组，dependsOn 填草稿编号或多个编号组成的数组。</p>
      <p>多前置必须有一个前置提交包含全部前置，否则需人工汇合。关键路径按可并行估算，不含排队等待。</p>
      <input type="file" accept=".md,.markdown,text/markdown" aria-label="导入本地 Markdown">
      <textarea aria-label="需求或 JSON 草稿" rows="6" style="width:100%;padding:10px;background:#111827;color:#eee;border-radius:8px;font-family:monospace" placeholder="输入需求，生成后可直接编辑 JSON 并重新校验"></textarea>
      <button data-preview>本地生成 / 校验草稿</button>　<button data-confirm disabled>确认入队</button>
      <p><button data-generate>${defaults.provider === 'codex' ? 'Codex' : 'Claude'} 拆解需求</button></p>
      <p role="alert" style="color:#f59e0b"></p><pre style="white-space:pre-wrap"></pre>
      <hr style="margin:14px 0"><strong>当前队列 · 依赖图</strong>　<button data-refresh>刷新</button><section></section>`;
    const select = selector => dialog.querySelector(selector);
    const editor = select('textarea');
    const message = select('[role=alert]');
    const confirm = select('[data-confirm]');
    const preview = select('pre');
    const section = select('section');
    let validated = '';
    function invalidate() {
      validated = preview.textContent = message.textContent = '';
      confirm.disabled = true;
    }
    function ensureIdle() {
      if (queue !== state || !activeRepo || loadFailed || state.shiftActive || inFlight.size) throw new Error('请确认仓库已正常加载且执行已停止。');
    }
    async function save() {
      renderAll();
      renderQueueGraph();
      if (!await persistState()) message.textContent = '队列已在内存更新，但保存失败，请勿重复入队。';
    }
    function renderQueueGraph() {
      const graph = describeGraph(queue.tasks);
      section.style.whiteSpace = 'pre-wrap';
      section.textContent = queue.tasks.length ? graph.summary : '队列为空';
      queue.tasks.forEach((task, index) => {
        const row = document.createElement('div');
        row.style.marginTop = '8px';
        if (task.status === 'queued') {
          for (const direction of [-1, 1]) {
            const button = document.createElement('button');
            button.textContent = direction < 0 ? '↑ 上移　' : '↓ 下移　';
            button.onclick = async () => {
              try {
                ensureIdle();
                if (reorderQueue(queue.tasks, task, direction)) await save();
              } catch (error) { message.textContent = error.message; }
            };
            row.append(button);
          }
        }
        row.append(graph.lines[index]);
        section.append(row);
      });
    }
    select('button').onclick = () => dialog.close();
    select('[data-refresh]').onclick = renderQueueGraph;
    editor.oninput = invalidate;
    select('input').onchange = async event => {
      const file = event.target.files[0];
      if (!file) return;
      invalidate();
      try {
        if (file.size > 400000) throw new Error('文件过大，请分批导入。');
        editor.value = await file.text();
        invalidate();
      } catch (error) { message.textContent = error.message; }
    };
    function previewDraft(source, strict) {
      invalidate();
      try {
        const drafts = parseDraft(source, strict);
        const normalized = JSON.stringify(drafts, null, 2);
        if (normalized.length > 100000) throw new Error('展开后的草稿过长，请分批导入。');
        editor.value = validated = normalized;
        const graph = describeGraph(drafts);
        preview.textContent = [`${drafts.length} 项 · 请核对上方指令后确认`, graph.summary, ...graph.lines].join('\n');
        confirm.disabled = false;
      } catch (error) { message.textContent = error.message; }
    }
    const localPreview = select('[data-preview]');
    localPreview.onclick = () => previewDraft(editor.value, false);
    const generate = select('[data-generate]');
    generate.onclick = async () => {
      if (generate.disabled) return;
      const requirements = editor.value;
      try {
        ensureIdle();
        if (!confirmAnalysis(requirements, defaults)) return;
        invalidate();
        generate.disabled = localPreview.disabled = editor.disabled = select('input').disabled = true;
        message.textContent = '正在拆解，最长等待 2 分钟。关闭窗口不取消已发送的请求。';
        const drafts = await desktop.generatePlan({ requirements, ...defaults, confirmed: true });
        ensureIdle();
        if (editor.value !== requirements) throw new Error('输入已变化，已丢弃拆解结果。');
        previewDraft(JSON.stringify(drafts), true);
      } catch (error) { message.textContent = error.message; }
      finally { generate.disabled = localPreview.disabled = editor.disabled = select('input').disabled = false; }
    };
    confirm.onclick = async () => {
      try {
        ensureIdle();
        if (!validated || validated !== editor.value) throw new Error('请重新校验草稿。');
        const tasks = createTasks(parseDraft(validated), allocateTaskId, createLocalTask);
        queue.tasks.push(...tasks);
        invalidate();
        editor.value = '';
        message.textContent = `已加入 ${tasks.length} 项，未开始执行。`;
        await save();
      } catch (error) { message.textContent = error.message; }
    };
    renderQueueGraph();
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  }

  if (typeof window !== 'undefined') {
    window.showPlanner = showPlanner;
    window.requirementPlanner = { parseDraft, confirmAnalysis };
  }
  if (typeof module !== 'undefined') module.exports = { parseDraft, createTasks, describeGraph, reorderQueue };
})();
