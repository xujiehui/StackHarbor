'use strict';

async function showDiagnostics() {
  if (!desktop?.diagnose) return showToast('诊断仅在桌面端可用', 'amber');
  if (document.getElementById('diagnosticsModal')) return;
  const previousFocus = document.activeElement;
  function append(parent, tag, className, text = '') {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = text;
    parent.append(element);
    return element;
  }

  const modal = append(document.body, 'div', 'app-modal');
  modal.id = 'diagnosticsModal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', '诊断中心');
  const surface = append(modal, 'div', 'modal-surface max-w-lg');
  const heading = append(surface, 'div', 'modal-heading');
  const title = append(heading, 'div', 'min-w-0');
  append(title, 'h2', '', '诊断中心');
  const subtitle = append(title, 'p', '');
  subtitle.setAttribute('aria-live', 'polite');
  const close = append(heading, 'button', 'modal-close', '×');
  close.setAttribute('aria-label', '关闭');
  close.addEventListener('click', () => {
    modal.remove();
    previousFocus?.focus();
  });
  modal.addEventListener('keydown', event => {
    if (event.key === 'Escape') close.click();
  });
  close.focus();
  const content = append(surface, 'div', 'p-5 space-y-3 text-xs');
  const actions = append(content, 'div', 'flex gap-2');
  const refresh = append(actions, 'button', 'secondary-button', '重新检测');
  const download = append(actions, 'button', 'secondary-button', '导出脱敏报告');
  const results = append(content, 'div', 'space-y-3');
  let exportData;

  function section(name) {
    const group = append(results, 'section', 'rounded-lg border border-slate-700 p-3 space-y-2');
    append(group, 'h3', 'font-semibold', name);
    return group;
  }

  function render({ system, resources, tools, directories, keepAwake }) {
    const percent = value => value == null ? '未知' : `${value}%`;
    const size = bytes => bytes == null ? '未知' : `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
    const power = resources.onBattery == null ? '供电未知' : resources.onBattery ? '电池供电' : '外接电源';
    const thermal = { nominal: '正常', fair: '温热', serious: '过热', critical: '严重过热' };
    const summary = section(`资源并发上限 ${resources.limit} · ${resources.reason}`);
    append(summary, 'p', '', `CPU ${percent(resources.cpuPercent)} · 可用内存 ${size(resources.freeMemory)} / ${size(resources.totalMemory)}`);
    append(summary, 'p', '', `磁盘可用 ${size(resources.freeDisk)} · 主进程 RSS ${size(resources.processRss)}`);
    append(summary, 'p', '', `在途任务 ${resources.activeRuns} · Worktree ${resources.worktrees ?? '未知'}`);
    append(summary, 'p', '', `${power} · 电量 ${percent(resources.batteryPercent)} · 热状态 ${thermal[resources.thermal] || '未知'}`);
    const environment = section(`${system.platform} ${system.release} · ${system.arch}`);
    append(environment, 'p', '', `Node ${system.node} · Electron ${system.electron ?? '未知'} · 防休眠${keepAwake.active ? '已开启' : keepAwake.available ? '未开启' : '不可用'}`);
    for (const tool of tools) {
      if (!tool.path) {
        append(environment, 'p', 'text-amber-400', `${tool.name} 未找到或不可执行，请检查安装和 PATH`);
        continue;
      }
      append(environment, 'p', '', `${tool.name} ${tool.version || '版本未知'}${tool.login ? ` · ${tool.login}` : ''}`);
      append(environment, 'p', 'text-slate-400 break-all', tool.path);
    }
    const locations = section('本地目录 · 导出时移除所有路径');
    const labels = { data: '数据', worktrees: 'Worktree', temp: '临时' };
    for (const directory of directories) {
      append(locations, 'p', 'break-all', `${labels[directory.name]}（${directory.status}）${directory.path}`);
    }
  }

  async function check() {
    refresh.disabled = download.disabled = true;
    subtitle.textContent = '正在检测本机环境，不调用模型…';
    results.textContent = '';
    try {
      const report = await desktop.diagnose();
      if (!modal.isConnected) return;
      render(report);
      exportData = JSON.stringify(report, (key, value) => key === 'path' ? undefined : value, 2);
      subtitle.textContent = `检测于 ${new Date(report.checkedAt).toLocaleString()}`;
      download.disabled = false;
    } catch {
      subtitle.textContent = '检测失败，请重新检测';
    } finally {
      refresh.disabled = false;
    }
  }
  refresh.addEventListener('click', check);
  download.addEventListener('click', () => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([exportData], { type: 'application/json' }));
    link.download = `nightshift-diagnostics-${Date.now()}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });
  await check();
}
