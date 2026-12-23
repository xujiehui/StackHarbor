'use strict';

function readVisualOptions(fields) {
  const beforeUrl = fields.beforeUrl.value.trim();
  const afterUrl = fields.afterUrl.value.trim();
  for (const address of [beforeUrl, afterUrl]) {
    let parsed;
    try { parsed = new URL(address); } catch { throw new Error('请填写完整的 HTTP 回环地址'); }
    if (parsed.protocol !== 'http:' || parsed.username || parsed.password ||
        !/^(localhost|127(?:\.\d+){3}|\[::1\])$/.test(parsed.hostname)) {
      throw new Error('仅支持不带凭据的本机 HTTP 回环服务');
    }
  }
  const dataLabel = fields.dataLabel.value.trim();
  if (!dataLabel) throw new Error('请填写两端共用的测试数据标识');
  let actions;
  try { actions = JSON.parse(fields.actions.value); } catch { throw new Error('操作不是有效的 JSON'); }
  if (!Array.isArray(actions) || actions.some(action =>
    !['click', 'fill', 'wait'].includes(action?.type) || typeof action.selector !== 'string' || !action.selector.trim() ||
    ((action.type === 'fill' || 'value' in action) && typeof action.value !== 'string') ||
    Object.keys(action).some(key => !['type', 'selector', 'value'].includes(key)))) {
    throw new Error('操作须为 click、fill 或 wait 数组，每项需有 selector，fill 还需字符串 value');
  }
  return { beforeUrl, afterUrl, dataLabel, actions };
}

function renderVisualResults(container, repoPath, task) {
  container.replaceChildren();
  if (!task.visual) return;
  const heading = document.createElement('p');
  heading.textContent = task.visual.summary;
  container.append(heading);
  for (const result of task.visual.results) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    const overflow = value => typeof value === 'number' ? `${value}px` : value ? '有' : '无';
    summary.textContent = `${result.width} × ${result.height} · 差异像素 ${result.changedPixels}/${result.totalPixels}` +
      ` · 溢出 ${overflow(result.beforeOverflow)} → ${overflow(result.afterOverflow)}` +
      ` · 控制台 ${result.consoleErrors.length} · 请求异常 ${result.requestErrors.length} · 展开对比`;
    details.append(summary);
    for (const message of [...result.consoleErrors.map(text => `控制台：${text}`), ...result.requestErrors.map(text => `请求：${text}`)]) {
      const line = document.createElement('p');
      line.textContent = message;
      details.append(line);
    }
    const images = document.createElement('div');
    images.className = 'grid grid-cols-3 gap-2';
    details.append(images);
    details.ontoggle = async () => {
      if (!details.open || images.childElementCount) return;
      await Promise.all(['beforeImage', 'afterImage', 'diffImage'].map(async (key, index) => {
        const figure = document.createElement('figure');
        const caption = ['修改前', '修改后', '差异图'][index];
        figure.textContent = caption;
        images.append(figure);
        try {
          const image = document.createElement('img');
          image.alt = caption;
          image.className = 'w-full';
          image.src = await desktop.visualImage(repoPath, task.id, result[key]);
          figure.append(image);
        } catch { figure.textContent = `${caption}无法读取`; }
      }));
    };
    container.append(details);
  }
}

function renderVisualCheck(task, container) {
  const repoPath = activeRepo?.repoPath;
  if (!repoPath) return;
  const entry = document.createElement('button');
  entry.className = 'p-3 text-xs underline';
  entry.textContent = '视觉验收 · 人工结论与证据包';
  container.append(entry);
  entry.onclick = () => {
    const dialog = document.createElement('dialog');
    dialog.className = 'modal-surface max-w-4xl p-5 text-xs';
    dialog.innerHTML = `<form autocomplete="off" class="space-y-3 break-words">
      <h2 class="font-bold">视觉验收</h2>
      <p>请先启动修改前、修改后的 HTTP 回环服务，确保两端使用相同测试数据。操作会在两端各重复五档宽度，请勿执行真实交易或删除操作。页面和输入不可包含隐私数据，截图会保存到本地。</p>
      <label class="block">修改前 URL<input class="block w-full border rounded p-2" name="beforeUrl" placeholder="http://127.0.0.1:3000/"></label>
      <label class="block">修改后 URL<input class="block w-full border rounded p-2" name="afterUrl" placeholder="http://127.0.0.1:3001/"></label>
      <label class="block">相同测试数据标识<input class="block w-full border rounded p-2" name="dataLabel" placeholder="示例：样例订单 01"></label>
      <label class="block">操作 JSON 数组（无操作填 []）<textarea class="block w-full border rounded p-2" name="actions" rows="3" spellcheck="false">[]</textarea></label>
      <p>示例：[{"type":"fill","selector":"#search","value":"样例"},{"type":"click","selector":"#submit"},{"type":"wait","selector":".result"}]</p>
      <button type="submit" class="underline mr-3">开始对比</button>
      <button type="button" name="stop" hidden>取消对比</button>
      <section class="space-y-2"></section>
      <label class="block">人工结论<textarea class="block w-full border rounded p-2" name="conclusion" rows="2"></textarea></label>
      <button type="button" name="save" class="underline mr-3">保存人工结论</button>
      <button type="button" name="exportBundle" class="underline mr-3">导出证据包</button>
      <button type="button" name="dismiss">关闭</button>
      <p role="status"></p>
    </form>`;
    const form = dialog.querySelector('form');
    const fields = form.elements;
    const notice = dialog.querySelector('[role="status"]');
    const results = dialog.querySelector('section');
    fields.conclusion.value = task.conclusion || '';
    renderVisualResults(results, repoPath, task);
    const current = () => activeRepo?.repoPath === repoPath && state.tasks.includes(task);
    async function perform(message, operation) {
      if (!current() || localActionId || state.shiftActive || startingShift || switchingRepo || inFlight.size) {
        notice.textContent = '请结束当前批次及当前操作后重新打开验收';
        return;
      }
      localActionId = task.id;
      notice.textContent = message;
      dialog.oncancel = event => event.preventDefault();
      for (const field of form.elements) field.disabled = field !== fields.stop;
      try {
        notice.textContent = await operation();
      } catch (error) {
        notice.textContent = redactSecrets(error.message);
      } finally {
        fields.stop.hidden = true;
        for (const field of form.elements) field.disabled = false;
        dialog.oncancel = null;
        localActionId = null;
      }
    }
    async function saveReportState(report, message) {
      if (!state.lastShiftReport || state.lastShiftReport.shiftStartedAt === report.shiftStartedAt) {
        state.lastShiftReport = redactReport(report);
      }
      return await persistState() ? message : '报告已更新，但队列保存失败';
    }
    form.onsubmit = event => {
      event.preventDefault();
      return perform('正在确认并对比五档宽度…', async () => {
        const options = readVisualOptions(fields);
        fields.stop.hidden = false;
        const response = await desktop.runVisualCheck(repoPath, task.id, options);
        fields.stop.hidden = true;
        if (response.canceled) return '已取消对比';
        if (!current()) return '任务已变更，请重新打开验收';
        const { summary, screenshots, results: rows, report } = response;
        task.visual = redactReport({ summary, screenshots, results: rows });
        renderVisualResults(results, repoPath, task);
        return saveReportState(report, '对比完成，展开各档查看截图');
      });
    };
    fields.stop.onclick = async () => {
      if (fields.stop.hidden || fields.stop.disabled) return;
      fields.stop.disabled = true;
      notice.textContent = '正在取消…';
      try { await desktop.cancelVisualCheck(); } catch (error) {
        fields.stop.disabled = false;
        notice.textContent = redactSecrets(error.message);
      }
    };
    fields.save.onclick = () => perform('正在保存…', async () => {
      const text = redactSecrets(fields.conclusion.value.trim());
      if (!text) return '请填写人工结论';
      const report = await desktop.recordConclusion(repoPath, task.id, text);
      if (!current()) return '任务已变更，请重新打开验收';
      task.conclusion = text;
      return saveReportState(report, '人工结论已保存');
    });
    fields.exportBundle.onclick = () => perform('正在导出…', async () => {
      const result = await desktop.exportEvidence(repoPath, task.shiftStartedAt);
      return result.canceled ? '已取消导出' : `证据包已导出至 ${result.path}`;
    });
    fields.dismiss.onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  };
}
