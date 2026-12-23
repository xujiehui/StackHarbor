'use strict';

function showGateSettings() {
  if (document.getElementById('gateSettings')) return;
  if (state.shiftActive) return showToast('请先结束当前批次', 'amber');
  const previousFocus = document.activeElement;
  const modal = document.createElement('div');
  modal.id = 'gateSettings';
  modal.className = 'app-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', '多阶段门禁');
  modal.innerHTML = `<form class="modal-surface max-w-2xl text-xs">
    <div class="modal-heading"><h2>多阶段门禁</h2><button type="button" class="modal-close" aria-label="关闭">×</button></div>
    <div class="p-5 space-y-3">
      <label><input type="checkbox" name="baseline"> AI 开始前，在独立 Worktree 检查基线</label>
      <p>按列表顺序执行可信的本地命令。留空沿用原门禁；配置后替代原命令。必选失败禁止验收，基线存量或未知错误不自动修复。</p>
      <div class="space-y-3" data-list></div>
      <div class="flex justify-between"><button type="button" class="secondary-button" data-add>添加阶段</button><button class="primary-button" type="submit">保存门禁</button></div>
    </div></form>`;
  const form = modal.querySelector('form');
  const list = form.querySelector('[data-list]');
  const baseline = form.elements.baseline;
  baseline.checked = Boolean(state.baselineEnabled);
  function close() {
    modal.remove();
    previousFocus?.focus();
  }
  function addStage(stage = {}) {
    if (list.children.length >= 20) return showToast('最多添加 20 个阶段', 'amber');
    const row = document.createElement('fieldset');
    row.className = 'rounded-lg border border-slate-700 p-3 space-y-2';
    row.innerHTML = `<div class="flex gap-2 items-center">
      <input name="stageName" aria-label="阶段名称" placeholder="阶段名称" class="flex-1 min-w-0">
      <button type="button" data-up>上移</button><button type="button" data-down>下移</button><button type="button" data-delete>删除</button></div>
      <textarea name="command" required aria-label="门禁命令" class="w-full font-mono" placeholder="例如 npm test"></textarea>
      <div class="flex flex-wrap gap-3 items-center">
      <label><input type="checkbox" name="mandatory"> 必选</label>
      <label>超时（秒）<input class="w-20" type="number" required min="1" max="3600" name="timeoutSec"></label>
      <label>命令重试 <input class="w-16" type="number" required min="0" max="3" name="retries"></label>
      <select name="repair" aria-label="失败策略"><option value="ai">允许 AI 修复</option><option value="manual">仅人工处理</option></select></div>`;
    const fields = row.elements;
    fields.stageName.value = stage.name || '';
    fields.command.value = stage.command || '';
    fields.mandatory.checked = stage.required !== false;
    fields.timeoutSec.value = stage.timeoutSec ?? 600;
    fields.retries.value = stage.retries ?? 0;
    fields.repair.value = stage.repair || 'ai';
    row.querySelector('[data-up]').onclick = () => row.previousElementSibling?.before(row);
    row.querySelector('[data-down]').onclick = () => row.nextElementSibling?.after(row);
    row.querySelector('[data-delete]').onclick = () => row.remove();
    list.append(row);
  }
  (state.gates || []).forEach(addStage);
  form.querySelector('[data-add]').onclick = () => addStage();
  form.querySelector('.modal-close').onclick = close;
  form.onkeydown = event => { if (event.key === 'Escape') close(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (state.shiftActive) return showToast('请先结束当前批次', 'amber');
    const gates = Array.from(list.children, ({ elements }) => ({
      name: elements.stageName.value.trim(), command: elements.command.value.trim(), required: elements.mandatory.checked,
      timeoutSec: elements.timeoutSec.valueAsNumber, retries: elements.retries.valueAsNumber, repair: elements.repair.value,
    }));
    if (gates.some(stage => !stage.command)) return showToast('请填写门禁命令', 'amber');
    if (gates.length && !gates.some(stage => stage.required)) return showToast('至少需要一个必选门禁', 'amber');
    state.gates = gates;
    state.baselineEnabled = baseline.checked;
    if (await persistState()) close();
  };
  document.body.append(modal);
  baseline.focus();
}
