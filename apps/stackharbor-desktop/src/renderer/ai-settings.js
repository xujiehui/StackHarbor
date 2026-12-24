'use strict';

const aiSettings = (() => {
  let settings = aiConfiguration.defaultSettings();
  let draft = structuredClone(settings);
  let initialized = false;
  let loadingError = '';
  let busy = '';
  let testingProvider = '';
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

  function renderProviderCard(provider, disabled) {
    const label = provider === 'codex' ? 'Codex CLI' : 'Claude Code';
    const active = provider === draft.provider;
    const testing = busy === 'test' && testingProvider === provider;
    const response = result?.provider === provider ? result : null;
    let status = testing ? '测试中' : '未测试';
    let statusClass = '';
    if (response) {
      status = response.ok ? '已验证' : '未连通';
      statusClass = response.ok ? 'harbor-ai-success' : 'harbor-ai-warning';
    }
    return `<section class="harbor-ai-provider" aria-label="${label} 配置">
      <div class="harbor-ai-between"><h3><i data-lucide="${provider === 'codex' ? 'terminal' : 'asterisk'}" class="harbor-ai-icon harbor-ai-provider-${provider}"></i>${label}</h3>
        <span data-provider-status="${provider}" class="harbor-ai-badge ${statusClass}">${status}</span></div>
      <label class="harbor-ai-field"><span>模型 ID</span>
        <input name="${active ? 'model' : `model-${provider}`}" data-model-provider="${provider}" class="harbor-ai-control" value="${escapeHtml(draft.models[provider])}" list="harbor-models-${provider}" maxlength="100" spellcheck="false" placeholder="CLI 默认" ${disabled}>
        <datalist id="harbor-models-${provider}">${suggestions[provider].map(value => `<option value="${value}"></option>`).join('')}</datalist>
        <small>可填写当前 CLI 支持的模型别名或 ID。</small></label>
      <button type="button" ${active ? 'data-test-model' : ''} data-test-provider="${provider}" class="secondary-button harbor-ai-mini" ${disabled}>
        <i data-lucide="monitor" class="harbor-ai-icon"></i>${testing ? '正在请求模型…' : '测试模型连通性'}</button>
      <div data-model-status="${provider}" class="harbor-ai-test-status" aria-live="polite" aria-busy="${testing}">
        ${testing ? `<p>正在通过 ${label} 请求 ${escapeHtml(draft.models[provider] || 'CLI 默认模型')}，请稍候…</p>` : response ?
          `<p class="${response.ok ? 'harbor-ai-success' : 'harbor-ai-warning'}">${escapeHtml(response.message)}</p>
           <p class="harbor-ai-help">请求工具：${label} · 请求模型：${escapeHtml(response.model || 'CLI 默认模型（由 CLI 配置决定）')} · 耗时 ${(response.elapsedMs / 1000).toFixed(1)} 秒</p>` : ''}
      </div>
    </section>`;
  }

  function render() {
    const root = document.getElementById('aiSettingsContent');
    if (!root) return;
    const bridge = window.nightshiftDesktop;
    const options = suggestions[draft.provider];
    const model = draft.models[draft.provider];
    const selection = !model || options.includes(model) ? model : 'custom';
    const changed = JSON.stringify(draft) !== JSON.stringify(settings);
    const locked = busy || !initialized || !bridge || state.shiftActive || startingShift || backgroundActive;
    const disabled = locked ? 'disabled' : '';
    root.classList.add('harbor-ai-settings');
    // Native datalists provide the visible picker; retain preset for existing form consumers.
    root.innerHTML = `<form data-ai-settings>
      <div class="view-intro harbor-ai-title"><div class="harbor-ai-title-label"><h1 id="aiSettingsTitle">AI 设置</h1><span class="harbor-ai-badge harbor-ai-global">全局</span></div>
        <button type="submit" class="primary-button" aria-label="保存 AI 设置" ${disabled}><i data-lucide="check" class="harbor-ai-icon"></i>${busy === 'save' ? '保存中…' : '保存设置'}</button></div>
      <div class="harbor-ai-stack">
        <section class="work-panel harbor-ai-panel">
          <div class="panel-heading"><h2>默认执行器</h2><button type="button" data-ai-credentials class="harbor-ai-link" ${typeof showCredentialsSettings !== 'function' || locked ? 'disabled' : ''}>凭据管理<i data-lucide="chevron-right" class="harbor-ai-icon"></i></button></div>
          <div class="harbor-ai-executor-body">
            <label class="harbor-ai-field"><span>优先使用</span><select name="provider" class="harbor-ai-control" aria-label="默认 CLI" ${disabled}>
              <option value="codex" ${draft.provider === 'codex' ? 'selected' : ''}>Codex CLI</option>
              <option value="claude" ${draft.provider === 'claude' ? 'selected' : ''}>Claude Code</option></select></label>
            <select name="preset" hidden aria-label="模型选择" ${disabled}>
              <option value="" ${selection === '' ? 'selected' : ''}>沿用 CLI 默认模型</option>
              ${options.map(value => `<option value="${value}" ${selection === value ? 'selected' : ''}>${value}</option>`).join('')}
              <option value="custom" ${selection === 'custom' ? 'selected' : ''}>自定义模型 ID</option></select>
            <div class="harbor-ai-two">${['codex', 'claude'].map(provider => renderProviderCard(provider, disabled)).join('')}</div>
            <details class="harbor-ai-info harbor-ai-notes"><summary><i data-lucide="info" class="harbor-ai-icon"></i><span>修改默认配置只影响新任务。连接测试需确认后发起真实请求。</span><i data-lucide="chevron-down" class="harbor-ai-icon"></i></summary>
              <p>统一用于后续新对话、需求拆解、新建任务及新配置的交叉审查。任务手填模型或项目路由优先于全局默认。已有任务、续跑和历史草稿不改写；并发、截止时间和质量检查按执行设置生效。</p>
              <p>候选项不代表账号已开通；自定义网关可直接填写其模型 ID。沿用当前 CLI 的登录、服务地址和代理，不修改 CLI 配置。留空沿用 CLI 默认模型。</p>
              <p>测试前需确认：仅发送固定测试消息，不读取项目或执行任务。最长等待约 1 分钟。测试会验证模型实际响应，而非仅检查 CLI 安装或登录。</p>
            </details>
            <span data-save-status role="status" class="harbor-ai-save-status" ${!notice && !changed ? 'hidden' : ''}>${escapeHtml(notice || (changed ? '有未保存的修改；测试使用当前表单，不自动保存。' : '已保存的默认值将在后续新操作中使用。'))}</span>
            ${loadingError ? `<p role="alert" class="harbor-ai-warning">${escapeHtml(loadingError)} 重新保存将替换原 AI 设置，请先核对。</p>` : ''}
            ${!bridge ? '<p role="alert" class="harbor-ai-warning">请在桌面应用中保存设置和测试模型；演示页面不会发送请求。</p>' : ''}
            ${state.shiftActive || startingShift || backgroundActive ? '<p role="status" class="harbor-ai-warning">批次执行期间设置只读，结束后可保存或测试。</p>' : ''}
          </div>
        </section>
        <section class="work-panel harbor-ai-panel"><div class="panel-heading"><h2>能力连接</h2></div>
          <div class="harbor-ai-connection-row"><i data-lucide="layers" class="harbor-ai-icon"></i><div><h3>Skills</h3><p>版本化指令正文，不自动执行附带脚本。</p></div><button type="button" data-ai-directory="skills" class="secondary-button harbor-ai-mini"><i data-lucide="sliders-horizontal" class="harbor-ai-icon"></i>管理</button></div>
          <div class="harbor-ai-connection-row"><i data-lucide="box" class="harbor-ai-icon"></i><div><h3>MCP 工具</h3><p>按服务器绑定工具和项目范围。</p></div><button type="button" data-ai-directory="servers" class="secondary-button harbor-ai-mini"><i data-lucide="sliders-horizontal" class="harbor-ai-icon"></i>管理</button></div>
          <div class="harbor-ai-connection-row"><i data-lucide="refresh-cw" class="harbor-ai-icon"></i><div><h3>备用模型</h3><p>仅在符合配置的条件下切换，需单独授予项目权限。</p></div><button type="button" data-ai-fallback class="secondary-button harbor-ai-mini" ${typeof showFallbackSettings !== 'function' || locked ? 'disabled' : ''}><i data-lucide="sliders-horizontal" class="harbor-ai-icon"></i>配置</button></div>
        </section>
        <div><button type="button" data-ai-manage-all class="harbor-ai-link">管理角色、Skills、MCP 与项目授权<i data-lucide="chevron-right" class="harbor-ai-icon"></i></button></div>
      </div>
    </form>`;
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
    for (const control of root.querySelectorAll('[data-model-provider]')) {
      control.oninput = () => {
        const provider = control.getAttribute('data-model-provider');
        draft.models[provider] = control.value.trim();
        notice = '';
        if (provider === draft.provider) controls.preset.value = suggestions[provider].includes(draft.models[provider]) ? draft.models[provider] : draft.models[provider] ? 'custom' : '';
        result = null;
        const saveStatus = root.querySelector('[data-save-status]');
        saveStatus.hidden = false;
        saveStatus.textContent = '有未保存的修改；测试使用当前表单，不自动保存。';
        for (const status of root.querySelectorAll('[data-provider-status]')) {
          status.textContent = '未测试';
          status.className = 'harbor-ai-badge';
        }
        for (const panel of root.querySelectorAll('[data-model-status]')) panel.replaceChildren();
        const hint = document.createElement('p');
        hint.textContent = '配置已修改，请重新测试。';
        root.querySelector(`[data-model-status="${provider}"]`).append(hint);
      };
    }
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
    for (const button of root.querySelectorAll('[data-test-provider]')) {
      button.onclick = async () => {
        if (locked) return;
        const provider = button.getAttribute('data-test-provider');
        try {
          const requested = aiConfiguration.validateSettings({ ...draft, provider });
          busy = 'test';
          testingProvider = provider;
          result = null;
          render();
          const response = await bridge.testAiConnection(requested);
          if (!response.canceled) result = response;
          else notice = '已取消测试，未发送模型请求。';
        } catch (error) { result = { ok: false, provider, model: draft.models[provider], elapsedMs: 0, message: error.message }; }
        finally { busy = ''; testingProvider = ''; render(); }
      };
    }
    root.querySelector('[data-ai-credentials]').onclick = () => { if (!locked && typeof showCredentialsSettings === 'function') showCredentialsSettings(); };
    root.querySelector('[data-ai-fallback]').onclick = () => { if (!locked && typeof showFallbackSettings === 'function') showFallbackSettings(); };
    root.querySelector('[data-ai-manage-all]').onclick = () => switchTab('team');
    for (const button of root.querySelectorAll('[data-ai-directory]')) button.onclick = () => {
      switchTab('team');
      document.querySelector(`#view-team [data-team-directory="${button.getAttribute('data-ai-directory')}"]`)?.click();
    };
    window.lucide?.createIcons({ attrs: { 'aria-hidden': 'true' } });
  }

  return { getDefaults, initialize, render };
})();

function getAiDefaults(provider) {
  return aiSettings.getDefaults(provider);
}
