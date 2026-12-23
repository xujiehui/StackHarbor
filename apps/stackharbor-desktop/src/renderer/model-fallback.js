'use strict';

// 授权不写入队列、项目配置或备份；每个项目只能授权下一班。
const fallbackGrants = new Map();

function showFallbackSettings() {
  if (!activeRepo || state.shiftActive || startingShift || inFlight.size) {
    return showToast('请在本地项目执行前设置备用模型。', 'amber');
  }
  const { repoPath } = activeRepo;
  const previous = fallbackGrants.get(repoPath);
  const dialog = document.createElement('dialog');
  dialog.className = 'modal-surface p-5 text-xs';
  dialog.innerHTML = `<form class="space-y-3">
    <h2 class="font-bold">备用模型 · 仅下一批次</h2>
    <p></p>
    <label class="block">供应商 <select name="provider"><option value="codex">Codex</option><option value="claude">Claude Code</option></select></label>
    <label class="block">备用模型 <input name="model" required maxlength="100" placeholder="输入明确的模型 ID"></label>
    <label class="block">退避秒数 <input name="seconds" type="number" min="10" max="3600" value="60" required></label>
    <label class="block">本批次最多切换任务数 <input name="limit" type="number" min="1" max="20" value="1" required></label>
    <p>仅 Claude 限流或服务故障可切换，每任务一次。<br>备用方可读取任务和工作区，切换后保留原门禁与保护规则。</p>
    <label class="block"><input type="checkbox" name="consent" required> 我授权此项目在下一批次使用上述备用模型</label>
    <button type="submit">保存授权</button> <button type="button" name="disable">撤销授权</button> <button type="button" name="cancel">取消</button>
  </form>`;
  dialog.querySelector('p').textContent = repoPath;
  const form = dialog.querySelector('form');
  const fields = form.elements;
  const defaults = getAiDefaults();
  fields.provider.value = defaults.provider;
  fields.model.value = defaults.model;
  fields.provider.onchange = () => { fields.model.value = getAiDefaults(fields.provider.value).model; };
  if (previous) {
    for (const key of ['provider', 'model', 'seconds', 'limit']) fields[key].value = previous[key];
    fields.consent.checked = previous.beforeShift === state.shiftStartedAt;
  }
  fields.cancel.onclick = () => dialog.close();
  fields.disable.onclick = () => { fallbackGrants.delete(repoPath); dialog.close(); };
  form.onsubmit = event => {
    event.preventDefault();
    if (activeRepo?.repoPath !== repoPath || state.shiftActive || startingShift || inFlight.size) return dialog.close();
    const provider = fields.provider.value;
    const model = fields.model.value.trim();
    const seconds = fields.seconds.valueAsNumber;
    const limit = fields.limit.valueAsNumber;
    if (!fields.consent.checked || !['claude', 'codex'].includes(provider) || !/^[a-zA-Z0-9][\w.:/-]{0,99}$/.test(model)
        || !Number.isInteger(seconds) || seconds < 10 || seconds > 3600 || !Number.isInteger(limit) || limit < 1 || limit > 20) {
      return showToast('请检查备用模型、退避时间和授权次数。', 'amber');
    }
    fallbackGrants.set(repoPath, { provider, model, seconds, limit, beforeShift: state.shiftStartedAt, used: 0 });
    dialog.close();
  };
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}

// 每次开班预检都调用，包括没有授权的项目。上班未派出的备用任务须人工恢复。
function fallbackProviders(queuedTasks) {
  if (!activeRepo || state.shiftActive) return [];
  for (const task of queuedTasks) {
    if (task.status === 'cooling_down' && task.fallbackShiftStartedAt) {
      task.status = 'needs_human';
      task.reason = '备用模型授权已随上一批次结束而失效，请检查现场后手动重新入队。';
    }
  }
  const grant = fallbackGrants.get(activeRepo.repoPath);
  if (!grant || grant.beforeShift !== state.shiftStartedAt) {
    fallbackGrants.delete(activeRepo.repoPath);
    return [];
  }
  grant.tasks = new Set(queuedTasks.filter(task => ['queued', 'cooling_down'].includes(task.status)
    && task.provider === 'claude' && (grant.provider !== task.provider || grant.model !== task.model)));
  return grant.tasks.size ? [grant.provider] : [];
}

function scheduleFallback(task, result) {
  const grant = fallbackGrants.get(activeRepo?.repoPath);
  const shift = state.shiftStartedAt;
  if (!grant?.tasks?.has(task) || !state.shiftActive || !shift || task.shiftStartedAt !== shift
      || shift === grant.beforeShift || (grant.shift && grant.shift !== shift) || grant.used >= grant.limit
      || pausedByUser || lastSaveFailed || inFlight.get(task.id)?.canceled) return false;

  const limited = result.status === 'cooling_down' && (!result.failureKind || result.failureKind === 'rate_limit');
  const unavailable = result.status === 'needs_human' && result.failureKind === 'service';
  if ((!limited && !unavailable) || task.status !== result.status || task.provider !== 'claude' || !task.worktree
      || result.canceled || result.deferred || result.commitSha || result.guard?.ok === false
      || result.verifyPassed != null || result.gateResults?.length || result.verifyOutput) return false;

  const cooldownUntil = Date.now() + grant.seconds * 1000;
  if (!(cooldownUntil < localDeadline) || blockedProviders.has(grant.provider)
      || (grant.provider === task.provider && grant.model === task.model)) return false;

  // 不转发原始 CLI 输出、会话、日志或路径，后续派发仍复核截止、取消与安全条件。
  const cause = limited ? '限流' : '服务不可用';
  const feedback = redactSecrets([task.feedback, `Claude 因${cause}停止。请先检查当前 Worktree 的已有改动，再继续原任务；保留原门禁及保护规则。`].filter(Boolean).join('\n'));
  grant.shift = shift;
  grant.tasks.delete(task);
  grant.used++;
  Object.assign(task, {
    status: 'cooling_down', cooldownUntil, fallbackShiftStartedAt: shift,
    provider: grant.provider, model: grant.model, sessionId: '', feedback,
    reason: `Claude ${cause}，${grant.seconds} 秒后由调度器复核备用模型 ${grant.provider}/${grant.model}（本批次 ${grant.used}/${grant.limit}）。`,
  });
  return true;
}
