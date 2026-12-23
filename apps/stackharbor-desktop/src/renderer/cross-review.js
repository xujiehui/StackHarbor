'use strict';

function showCrossReviewSettings() {
  if (document.getElementById('crossReviewSettings')) return;
  if (state.shiftActive) return showToast('请先结束当前批次', 'amber');
  const previousFocus = document.activeElement;
  const modal = document.createElement('div');
  modal.id = 'crossReviewSettings';
  modal.className = 'app-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', '只读交叉审查');
  modal.innerHTML = `<form class="modal-surface max-w-2xl text-xs">
    <div class="modal-heading"><h2>只读交叉审查</h2><button type="button" class="modal-close" aria-label="关闭">×</button></div>
    <div class="p-5 space-y-3">
      <label><input name="enabled" type="checkbox"> 门禁通过后使用所选 CLI 独立审查</label>
      <p>只发送经规则脱敏的 Git 差异，仍可能包含敏感信息。审查禁用工具，不会自动修改代码。阻断后请打回重跑并重新验证。</p>
      <fieldset class="space-y-3">
        <label class="block">工具 <select name="provider"><option value="codex">Codex CLI</option><option value="claude">Claude Code</option></select></label>
        <label class="block">模型 <input name="model" maxlength="100" placeholder="留空使用 CLI 默认模型"></label>
        <label class="block">独立轮次 <input name="rounds" required type="number" min="1" max="5"></label>
        <label class="block">达到此等级即阻断 <select name="blockLevel" required>
          <option value="low">低</option><option value="medium">中</option><option value="high">高</option><option value="critical">严重</option>
        </select></label>
      </fieldset>
      <button class="primary-button" type="submit">保存审查设置</button>
    </div></form>`;
  const form = modal.querySelector('form');
  const fields = form.elements;
  const config = state.crossReview || {};
  const roles = typeof aiTeam !== 'undefined' ? aiTeam.getRoles('review') : [];
  const roleLabel = document.createElement('label');
  roleLabel.className = 'block';
  roleLabel.textContent = '审查角色（角色任务及团队汇合默认使用 reviewer）';
  const roleSelect = document.createElement('select');
  roleSelect.name = 'roleId';
  roleSelect.add(new Option('沿用独立只读审查', ''));
  for (const role of roles) roleSelect.add(new Option(`${role.name} v${role.version}`, role.id));
  roleSelect.value = config.roleId || '';
  roleLabel.append(roleSelect);
  form.querySelector('fieldset').prepend(roleLabel);
  const defaults = getAiDefaults();
  fields.enabled.checked = config.enabled === true;
  fields.provider.value = config.provider || (config.enabled ? 'claude' : defaults.provider);
  fields.model.value = config.model ?? getAiDefaults(fields.provider.value).model;
  fields.rounds.value = config.rounds ?? 1;
  fields.blockLevel.value = config.blockLevel || 'high';
  fields.provider.onchange = () => {
    fields.model.value = getAiDefaults(fields.provider.value).model;
  };
  roleSelect.onchange = () => {
    const role = roles.find(candidate => candidate.id === roleSelect.value);
    if (role) { fields.provider.value = role.provider; fields.model.value = role.model; }
  };
  fields.enabled.onchange = () => { form.querySelector('fieldset').disabled = !fields.enabled.checked; };
  fields.enabled.onchange();
  function close() {
    modal.remove();
    previousFocus?.focus();
  }
  form.querySelector('.modal-close').onclick = close;
  form.onkeydown = event => { if (event.key === 'Escape') close(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (state.shiftActive) return showToast('请先结束当前批次', 'amber');
    const model = fields.model.value.trim();
    if (fields.enabled.checked && model && !/^[a-zA-Z0-9][\w.:/-]{0,99}$/.test(model)) return showToast('请填写有效的模型名称', 'amber');
    state.crossReview = fields.enabled.checked ? {
      enabled: true, provider: fields.provider.value, model,
      rounds: fields.rounds.valueAsNumber, blockLevel: fields.blockLevel.value,
      ...(roleSelect.value ? { roleId: roleSelect.value, roleVersion: roles.find(role => role.id === roleSelect.value)?.version } : {}),
    } : { ...config, enabled: false };
    if (await persistState()) close();
    else state.crossReview = config;
  };
  document.body.append(modal);
  fields.enabled.focus();
}
