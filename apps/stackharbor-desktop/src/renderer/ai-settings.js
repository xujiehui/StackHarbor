'use strict';

const aiSettings = (() => {
  let settings = aiConfiguration.defaultSettings();
  let draft = structuredClone(settings);
  let initialized = false;
  let loadingError = '';
  let busy = '';
  let result = null;
  let notice = '';
  const suggestions = { codex: ['gpt-6.1-sol', 'gpt-5-codex'], claude: ['sonnet', 'opus', 'haiku'] };

  function getDefaults(provider) {
    return aiConfiguration.resolveDefaults(settings, provider);
  }

  async function initialize() {
    try {
      if (window.nightshiftDesktop) settings = aiConfiguration.validateSettings(await window.nightshiftDesktop.loadAiSettings());
      draft = structuredClone(settings);
      loadingError = '';
    } catch (error) { loadingError = error.message; }
    initialized = true;
    render();
  }

  function render() {
    const root = document.getElementById('aiSettingsContent');
    if (!root) return;
    const bridge = window.nightshiftDesktop;
    const options = suggestions[draft.provider];
    const model = draft.models[draft.provider];
    const selection = !model || options.includes(model) ? model : 'custom';
    const label = draft.provider === 'codex' ? 'Codex CLI' : 'Claude Code';
    const changed = JSON.stringify(draft) !== JSON.stringify(settings);
    const locked = busy || !initialized || !bridge || state.shiftActive || startingShift || backgroundActive;
    const disabled = locked ? 'disabled' : '';
    const field = 'w-full rounded-lg border border-slate-700 bg-obsidian-950 px-3 py-2 text-sm text-slate-200';
    root.innerHTML = `<div class="space-y-4 max-w-3xl">
      <section class="work-panel">
        <div class="panel-heading"><div class="panel-title"><span class="panel-icon"><i data-lucide="bot" class="w-4 h-4"></i></span>
          <div><h2>全局默认工具与模型</h2><p>统一用于后续新对话、需求拆解、新建任务及新配置的交叉审查。</p></div></div></div>
        <form data-ai-settings class="p-5 space-y-4 text-sm">
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label class="block space-y-2"><span>默认 CLI</span><select name="provider" class="${field}" ${disabled}>
              <option value="codex" ${draft.provider === 'codex' ? 'selected' : ''}>Codex CLI（默认）</option>
              <option value="claude" ${draft.provider === 'claude' ? 'selected' : ''}>Claude Code</option></select></label>
            <label class="block space-y-2"><span>模型选择</span><select name="preset" class="${field}" ${disabled}>
              <option value="" ${selection === '' ? 'selected' : ''}>沿用 CLI 默认模型</option>
              ${options.map(value => `<option value="${value}" ${selection === value ? 'selected' : ''}>${value}</option>`).join('')}
              <option value="custom" ${selection === 'custom' ? 'selected' : ''}>自定义模型 ID</option></select></label>
          </div>
          <label class="block space-y-2"><span>模型 ID（可直接编辑）</span>
            <input name="model" class="${field} font-mono" value="${escapeHtml(model)}" maxlength="100" spellcheck="false" placeholder="留空沿用 CLI 默认模型" ${disabled}></label>
          <p class="text-xs text-slate-400">候选项不代表账号已开通；自定义网关可直接填写其模型 ID。沿用当前 CLI 的登录、服务地址和代理，不修改 CLI 配置。</p>
          <p class="text-xs text-slate-400">任务手填模型或项目路由优先于全局默认。已有任务、续跑和历史草稿不改写；并发、截止时间和质量检查按执行设置生效。</p>
          ${loadingError ? `<p role="alert" class="text-rose-300">${escapeHtml(loadingError)} 重新保存将替换原 AI 设置，请先核对。</p>` : ''}
          ${!bridge ? '<p role="alert">请在桌面应用中保存设置和测试模型；演示页面不会发送请求。</p>' : ''}
          <div class="flex flex-wrap items-center gap-3">
            <button class="primary-button" ${disabled}>${busy === 'save' ? '保存中…' : '保存 AI 设置'}</button>
            <button type="button" data-test-model class="secondary-button" ${disabled}>${busy === 'test' ? '正在请求模型…' : '测试模型连通性'}</button>
            <span data-save-status role="status" class="text-xs text-slate-400">${escapeHtml(notice || (changed ? '有未保存的修改；测试使用当前表单，不自动保存。' : '已保存的默认值将在后续新操作中使用。'))}</span>
          </div>
          <p class="text-xs text-slate-400">测试前需确认：仅发送固定测试消息，不读取项目或执行任务。最长等待约 1 分钟。</p>
          ${state.shiftActive || startingShift || backgroundActive ? '<p role="status">批次执行期间设置只读，结束后可保存或测试。</p>' : ''}
        </form>
      </section>
      <section class="work-panel p-5 space-y-2 text-sm" aria-live="polite" aria-busy="${busy === 'test'}">
        <h2 class="font-semibold">模型连通性</h2>
        ${busy === 'test' ? `<p>正在通过 ${label} 请求 ${escapeHtml(model || 'CLI 默认模型')}，请稍候…</p>` : result ?
          `<p class="${result.ok ? 'text-emerald-300' : 'text-amber-300'}">${escapeHtml(result.message)}</p>
           <p class="text-xs text-slate-400">请求工具：${result.provider === 'codex' ? 'Codex CLI' : 'Claude Code'} · 请求模型：${escapeHtml(result.model || 'CLI 默认模型（由 CLI 配置决定）')} · 耗时 ${(result.elapsedMs / 1000).toFixed(1)} 秒</p>` :
          '<p class="text-slate-400">尚未测试当前配置。测试会验证模型实际响应，而非仅检查 CLI 安装或登录。</p>'}
      </section>
    </div>`;
    const form = root.querySelector('[data-ai-settings]');
    const controls = form.elements;
    controls.provider.onchange = () => { draft.provider = controls.provider.value; result = null; notice = ''; render(); };
    controls.preset.onchange = () => {
      const custom = controls.preset.value === 'custom';
      if (!custom) draft.models[draft.provider] = controls.preset.value;
      else if (options.includes(model)) draft.models[draft.provider] = '';
      result = null;
      notice = '';
      render();
      if (custom) {
        root.querySelector('[name=preset]').value = 'custom';
        root.querySelector('[name=model]').focus();
      }
    };
    controls.model.oninput = () => {
      draft.models[draft.provider] = controls.model.value.trim();
      notice = '';
      controls.preset.value = suggestions[draft.provider].includes(draft.models[draft.provider]) ? draft.models[draft.provider] : draft.models[draft.provider] ? 'custom' : '';
      result = null;
      root.querySelector('[data-save-status]').textContent = '有未保存的修改；测试使用当前表单，不自动保存。';
      const testPanel = root.querySelector('[aria-live]');
      testPanel.querySelectorAll('p').forEach(paragraph => paragraph.remove());
      const hint = document.createElement('p');
      hint.textContent = '配置已修改，请重新测试。';
      testPanel.append(hint);
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (locked) return;
      try {
        const requested = aiConfiguration.validateSettings(draft);
        busy = 'save';
        render();
        settings = aiConfiguration.validateSettings(await bridge.saveAiSettings(requested));
        draft = structuredClone(settings);
        loadingError = '';
        notice = 'AI 设置已保存。';
        document.dispatchEvent(new Event('nightshift:ai-settings-changed'));
      } catch (error) { notice = `保存失败：${error.message}`; }
      finally { busy = ''; render(); }
    };
    root.querySelector('[data-test-model]').onclick = async () => {
      if (locked) return;
      try {
        const requested = aiConfiguration.validateSettings(draft);
        busy = 'test';
        result = null;
        render();
        const response = await bridge.testAiConnection(requested);
        if (!response.canceled) result = response;
        else notice = '已取消测试，未发送模型请求。';
      } catch (error) { result = { ok: false, provider: draft.provider, model: draft.models[draft.provider], elapsedMs: 0, message: error.message }; }
      finally { busy = ''; render(); }
    };
    const capabilities = document.createElement('button');
    capabilities.className = 'secondary-button mt-4';
    capabilities.textContent = '管理角色、Skills、MCP 与项目授权';
    capabilities.onclick = () => switchTab('team');
    root.append(capabilities);
    window.lucide?.createIcons({ attrs: { 'aria-hidden': 'true' } });
  }

  return { getDefaults, initialize, render };
})();

function getAiDefaults(provider) {
  return aiSettings.getDefaults(provider);
}
