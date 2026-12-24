'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, dialog } = require('electron');

const fixtureDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-desktop-smoke-'));
const repositoryName = 'nightshift-smoke-repository-with-a-long-name-for-testing-the-toolbar-layout';
const repoDirectory = path.join(fixtureDirectory, repositoryName);
const binDirectory = path.join(fixtureDirectory, 'bin');
const userDataDirectory = path.join(fixtureDirectory, 'user-data');
for (const directory of [repoDirectory, binDirectory, userDataDirectory]) fs.mkdirSync(directory);
app.setPath('userData', userDataDirectory);
app.dock?.hide();
process.env.PATH = `${binDirectory}${path.delimiter}${process.env.PATH}`;
process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 'NightShift Smoke';
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 'nightshift@example.invalid';

const git = (...args) => execFileSync('git', args, { cwd: repoDirectory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
git('init', '-b', 'main');
fs.writeFileSync(path.join(repoDirectory, 'README.md'), 'Smoke fixture\n');
git('add', 'README.md');
git('commit', '-m', 'Fixture');
fs.writeFileSync(path.join(binDirectory, 'claude'), `#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi
if [ "$1" = --version ]; then echo 'Claude fixture'; exit 0; fi
case " $* " in
  *" --model=gpt-6.1-sol "*) ;;
  *) echo 'Missing Claude model override' >&2; exit 2 ;;
esac
case "$*" in
  *"fixture-stack-v2"*) exit 3 ;;
  *"fixture-stack-v1"*"fixture-business-rule"*) ;;
  *) echo 'Missing frozen project knowledge' >&2; exit 4 ;;
esac
sleep 4
printf 'smoke test result\\n' > result.txt
printf '%s\\n' '{"type":"result","total_cost_usd":0.12,"result":"Implemented smoke result"}'
`, { mode: 0o700 });
fs.writeFileSync(path.join(binDirectory, 'codex'), `#!/bin/sh
if [ "$1" = login ]; then echo 'Logged in using ChatGPT'; exit 0; fi
if [ "$1" = --version ]; then echo 'Codex fixture'; exit 0; fi
if [ "$1" = mcp ]; then echo '[]'; exit 0; fi
case " $* " in
  *" --ephemeral "*)
    case " $* " in
      *" --model=fixture-unavailable "*) echo 'model_not_found private-fixture-token' >&2; exit 1 ;;
    esac
    printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"NIGHTSHIFT_OK"}}' '{"type":"turn.completed"}'
    exit 0 ;;
esac
for argument in "$@"; do
  if [ "$argument" = '--model=gpt-6.1-sol' ]; then
    printf '%s\\n' "$argument" > codex-model.txt
    exit 0
  fi
done
echo 'Missing Codex model override' >&2
exit 2
`, { mode: 0o700 });

let pickerCalls = 0;
dialog.showOpenDialog = async () => {
  pickerCalls += 1;
  return pickerCalls === 1 ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [repoDirectory] };
};
const reviewConfirmations = [];
const stateStore = require('../src/state-store');
const originalSave = stateStore.saveState;
let simulateDiskFull = true;
stateStore.saveState = (filename, snapshot) => {
  const queue = snapshot.repositories[snapshot.selectedRepo].queue;
  if (simulateDiskFull && queue.tasks.some(task => task.status === 'running')) {
    return { ok: false, error: 'ENOSPC fixture' };
  }
  return originalSave(filename, snapshot);
};
dialog.showMessageBox = async (_window, options) => {
  if (options.buttons.includes('保存项目授权')) {
    assert.match(options.detail, /读取项目：允许/);
    assert.match(options.detail, /修改代码：不允许/);
    assert.equal(options.defaultId, 0);
    return { response: 1 };
  }
  if (options.buttons.includes('测试模型')) {
    assert.match(options.detail, /固定测试消息/);
    assert.doesNotMatch(options.detail, new RegExp(repositoryName));
    return { response: 1 };
  }
  if (options.buttons.includes('信任并执行')) {
    assert.match(options.detail, /并发上限 .*停止派发/);
    assert.doesNotMatch(options.detail, /预算|额度|费用未知时暂停/);
    assert.match(options.detail, /保护路径：/);
    assert.match(options.detail, /质量检查：/);
    assert.equal(options.defaultId, 0);
    return { response: 1 };
  }
  reviewConfirmations.push(options);
  return { response: reviewConfirmations.length === 1 ? 0 : 1 };
};
function loadSavedTasks() {
  const savedState = require('../src/state-store').loadState(path.join(userDataDirectory, 'nightshift-state.json'));
  return savedState.repositories[savedState.selectedRepo].queue.tasks;
}
const rendererErrors = [];
app.on('browser-window-created', (_event, window) => {
  window.webContents.on('console-message', (_messageEvent, details) => {
    if (details.level === 'error') rendererErrors.push(details.message);
  });
});
require('../src/main.js');

async function waitFor(window, expression) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (await window.webContents.executeJavaScript(expression)) return;
    await delay(100);
  }
  const taskDiagnostics = await window.webContents.executeJavaScript(`state.tasks.map(({ id, status, reason, model, provider }) => ({ id, status, reason, model, provider }))`);
  throw new Error(`Renderer did not satisfy: ${expression}\n${JSON.stringify(taskDiagnostics)}\n${rendererErrors.join('\n')}`);
}

async function assertNoCostContent(window) {
  const content = await window.webContents.executeJavaScript(`(() => ({
    controls: document.querySelectorAll('#headerCostText, #kpiCost, #kpiCostSub, #cfgTotalBudget, #headerBudgetBar, #providerLimits, #codexRuns, #codexMinutes, #pauseUnknown, #simBudgetTripBtn, #resetBudgetAlertBtn, [name=budget]').length,
    text: Array.from(document.querySelectorAll('.app-header, .app-sidebar, .workspace-main, .app-modal, .harbor-dialog, dialog.modal-surface'), element => element.textContent).join('\\n'),
  }))()`);
  assert.equal(content.controls, 0, 'Cost and budget controls must not exist');
  assert.doesNotMatch(content.text, /费用|预算|额度|美元|USD|\$\s*\d/i);
}

function contrastRatio(firstColor, secondColor) {
  function luminance(color) {
    const channels = color.match(/\d+/g).slice(0, 3).map(channel => Number(channel) / 255);
    const [red, green, blue] = channels.map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  }
  const values = [luminance(firstColor), luminance(secondColor)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
}

async function assertWorkbenchLayout(window, width) {
  const { webContents } = window;
  webContents.enableDeviceEmulation({ screenPosition: 'desktop', viewSize: { width, height: 680 } });
  try {
    await waitFor(window, `window.innerWidth === ${width}`);
    const layout = await webContents.executeJavaScript(`(() => {
      const measure = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
      return {
        header: measure('.app-header'),
        footer: measure('.harbor-statusbar'),
        workbench: measure('.app-workbench'),
        picker: measure('#projectSelect'),
        nav: measure('.workspace-nav'),
        sidebar: measure('.app-sidebar'),
        sidebarVisible: document.querySelector('.app-sidebar').getClientRects().length > 0,
        pickerInSidebar: document.querySelector('.app-sidebar').contains(document.getElementById('projectSelect')),
        themeInPage: document.getElementById('view-themes').contains(document.getElementById('themeSelect')),
        main: measure('.workspace-content'),
        actions: measure('.toolbar-actions'),
        pageWidth: document.documentElement.scrollWidth,
      };
    })()`);
    assert.ok(layout.pickerInSidebar, 'Repository picker belongs to the global sidebar');
    assert.ok(layout.themeInPage, 'Theme picker belongs to the dedicated appearance page');
    assert.ok(layout.actions.right <= width, `Actions fit at ${width}px`);
    assert.ok(layout.pageWidth <= width, `Page has no horizontal overflow at ${width}px`);
    assert.equal(layout.workbench.top, layout.header.bottom);
    assert.equal(layout.workbench.bottom, layout.footer.top);
    if (width <= 860) {
      assert.equal(layout.header.height, 47);
      assert.equal(layout.footer.height, 28);
      assert.equal(layout.sidebarVisible, false, `Sidebar is hidden by default at ${width}px`);
      assert.equal(layout.main.left, 0);
      await webContents.executeJavaScript(`document.querySelector('.app-header [data-shell-action=sidebar]').click()`);
      await waitFor(window, `document.body.classList.contains('harbor-menu-open') && document.querySelector('.app-sidebar').getClientRects().length > 0`);
      const menu = await webContents.executeJavaScript(`(() => {
        const sidebar = document.querySelector('.app-sidebar').getBoundingClientRect().toJSON();
        const picker = document.getElementById('projectSelect').getBoundingClientRect().toJSON();
        return { sidebar, picker, shadeVisible: document.querySelector('.harbor-sidebar-shade').getClientRects().length > 0 };
      })()`);
      assert.equal(menu.sidebar.width, 232);
      assert.ok(menu.picker.width >= 100, `Repository picker is usable in the mobile menu at ${width}px`);
      assert.ok(menu.picker.left >= menu.sidebar.left && menu.picker.right <= menu.sidebar.right);
      assert.ok(menu.sidebar.right <= width && menu.shadeVisible, `Mobile menu and backdrop fit at ${width}px`);
      await webContents.executeJavaScript(`document.querySelector('.harbor-sidebar-shade').click()`);
      await waitFor(window, `!document.body.classList.contains('harbor-menu-open') && !document.querySelector('.app-sidebar').getClientRects().length`);
    } else {
      assert.equal(layout.header.height, 48);
      assert.equal(layout.footer.height, 27);
      const sidebarWidth = width >= 1500 ? 236 : width <= 1020 ? 176 : width <= 1190 ? 192 : 214;
      assert.equal(layout.sidebar.width, sidebarWidth);
      assert.equal(layout.sidebarVisible, true);
      assert.ok(layout.picker.width >= 100, `Repository picker is usable at ${width}px`);
      assert.ok(layout.picker.left >= layout.sidebar.left && layout.picker.right <= layout.sidebar.right);
      assert.ok(layout.picker.bottom <= layout.nav.top, `Repository picker precedes navigation at ${width}px`);
      assert.ok(layout.sidebar.right <= layout.main.left);
    }
  } finally {
    webContents.disableDeviceEmulation();
  }
}

app.on('quit', () => fs.rmSync(fixtureDirectory, { recursive: true, force: true }));
app.whenReady().then(async () => {
  const window = BrowserWindow.getAllWindows()[0];
  await waitFor(window, 'document.querySelector("#badgeQueueCount")?.textContent === "0" && !document.querySelector("#toggleShiftBtn").disabled');
  assert.match(await window.webContents.executeJavaScript('document.getElementById("toggleShiftBtn").textContent'), /选择本地仓库/);
  await assertNoCostContent(window);
  const workbenchViews = await window.webContents.executeJavaScript(`(() => {
    const visibleView = () => Array.from(document.querySelectorAll('.workspace-view'))
      .filter(view => view.getClientRects().length > 0 && view.textContent.trim()).map(view => view.id);
    const initial = visibleView();
    const visited = ['project', 'conversations', 'requirements', 'queue'].map(tab => {
      switchTab(tab);
      return visibleView();
    });
    return [initial, ...visited];
  })()`);
  assert.deepEqual(workbenchViews, [['view-home'], ['view-project'], ['view-conversations'], ['view-requirements'], ['view-queue']]);
  const conversationSidebars = await window.webContents.executeJavaScript(`(() => {
    switchTab('conversations');
    const globalSidebar = document.querySelector('.app-sidebar');
    const conversationSidebar = document.querySelector('#view-conversations .conversation-sidebar');
    const result = { globalVisible: globalSidebar.getClientRects().length > 0,
      conversationVisible: conversationSidebar.getClientRects().length > 0,
      separate: !globalSidebar.contains(conversationSidebar) };
    switchTab('queue');
    return result;
  })()`);
  assert.deepEqual(conversationSidebars, { globalVisible: true, conversationVisible: true, separate: true });
  const initialAiDefaults = await window.webContents.executeJavaScript(`(() => {
    switchTab('ai-settings');
    return { defaults: getAiDefaults(), provider: document.querySelector('#aiSettingsContent [name=provider]').value,
      visible: document.getElementById('view-ai-settings').getClientRects().length > 0 };
  })()`);
  assert.deepEqual(initialAiDefaults, { defaults: { provider: 'codex', model: '' }, provider: 'codex', visible: true });
  await window.webContents.executeJavaScript(`{
    const model = document.querySelector('#aiSettingsContent [name=model]');
    model.value = 'gpt-6.1-sol';
    model.dispatchEvent(new Event('input'));
    document.querySelector('#aiSettingsContent form').requestSubmit();
  }`);
  await waitFor(window, `getAiDefaults().model === 'gpt-6.1-sol' && document.getElementById('aiSettingsContent').textContent.includes('AI 设置已保存')`);
  assert.equal(fs.existsSync(path.join(userDataDirectory, 'ai-settings.json')), true);
  await window.webContents.executeJavaScript(`document.querySelector('#aiSettingsContent [data-test-model]').click()`);
  await waitFor(window, `document.getElementById('aiSettingsContent').textContent.includes('连通性测试通过')`);
  await window.webContents.executeJavaScript(`{
    const model = document.querySelector('#aiSettingsContent [name=model]');
    model.value = 'fixture-unavailable';
    model.dispatchEvent(new Event('input'));
    document.querySelector('#aiSettingsContent [data-test-model]').click();
  }`);
  await waitFor(window, `document.getElementById('aiSettingsContent').textContent.includes('无法使用所选模型')`);
  assert.doesNotMatch(await window.webContents.executeJavaScript(`document.getElementById('aiSettingsContent').textContent`), /private-fixture-token/);
  assert.equal(await window.webContents.executeJavaScript(`getAiDefaults().model`), 'gpt-6.1-sol', 'Testing does not save an edited model');
  await window.webContents.executeJavaScript(`{
    const provider = document.querySelector('#aiSettingsContent [name=provider]');
    provider.value = 'claude';
    provider.dispatchEvent(new Event('change'));
    const preset = document.querySelector('#aiSettingsContent [name=preset]');
    preset.value = 'sonnet';
    preset.dispatchEvent(new Event('change'));
    document.querySelector('#aiSettingsContent form').requestSubmit();
  }`);
  await waitFor(window, `getAiDefaults().provider === 'claude' && getAiDefaults().model === 'sonnet'`);
  await window.webContents.executeJavaScript(`{
    const provider = document.querySelector('#aiSettingsContent [name=provider]');
    provider.value = 'codex';
    provider.dispatchEvent(new Event('change'));
    const model = document.querySelector('#aiSettingsContent [name=model]');
    model.value = 'gpt-6.1-sol';
    model.dispatchEvent(new Event('input'));
    document.querySelector('#aiSettingsContent form').requestSubmit();
  }`);
  await waitFor(window, `getAiDefaults().provider === 'codex' && getAiDefaults().model === 'gpt-6.1-sol'`);
  await assertWorkbenchLayout(window, 1024);
  await assertWorkbenchLayout(window, 720);
  await window.webContents.executeJavaScript(`switchTab('queue')`);
  const defaultTheme = await window.webContents.executeJavaScript('document.getElementById("themeSelect").value');
  assert.equal(defaultTheme, 'jade');
  await window.webContents.executeJavaScript(`document.querySelector('.app-header [data-shell-action=themes]').click()`);
  await waitFor(window, `state.activeTab === 'themes' && document.getElementById('themeSelect').getClientRects().length > 0`);
  const palettes = await window.webContents.executeJavaScript(`(() => {
    const themeSelect = document.getElementById('themeSelect');
    const submitButton = document.querySelector('#newTaskForm [type="submit"]');
    const batchButton = document.getElementById('openBatchModalBtn');
    const batchIcon = batchButton.querySelector('svg');
    const statusIndicator = document.querySelector('#daemonPill .rounded-full');
    return Array.from(themeSelect.options, option => {
      themeSelect.value = option.value;
      themeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      return {
        theme: document.documentElement.dataset.theme,
        scheme: getComputedStyle(document.documentElement).colorScheme,
        surface: getComputedStyle(document.body).backgroundColor,
        text: getComputedStyle(document.body).color,
        action: getComputedStyle(submitButton).backgroundColor,
        actionText: getComputedStyle(submitButton).color,
        batchSurface: getComputedStyle(batchButton).backgroundColor,
        batchText: getComputedStyle(batchButton).color,
        batchIconStroke: getComputedStyle(batchIcon).stroke,
        status: getComputedStyle(statusIndicator).backgroundColor,
        statusToken: getComputedStyle(document.documentElement).getPropertyValue('--theme-success-text').trim().split(' ').filter(Boolean).join(', '),
      };
    });
  })()`);
  assert.deepEqual(palettes.map(palette => palette.theme), ['jade', 'midnight', 'ocean', 'dusk', 'paper', 'sage', 'sand']);
  assert.deepEqual(palettes.map(palette => palette.scheme), ['dark', 'dark', 'dark', 'dark', 'light', 'light', 'light']);
  const brandPalette = palettes.find(palette => palette.theme === defaultTheme);
  assert.equal(brandPalette.surface, 'rgb(16, 18, 20)');
  assert.equal(brandPalette.action, 'rgb(85, 226, 178)');
  assert.equal(new Set(palettes.map(palette => palette.surface)).size, palettes.length);
  assert.equal(new Set(palettes.map(palette => palette.action)).size, palettes.length);
  for (const palette of palettes) {
    assert.equal(palette.batchIconStroke, palette.batchText, `${palette.theme}: secondary icon inherits the button text color`);
    assert.equal(palette.status, `rgb(${palette.statusToken})`, `${palette.theme}: status follows its theme token`);
    assert.ok(contrastRatio(palette.surface, palette.text) >= 4.5, `${palette.theme}: main text contrast`);
    const primaryActionContrast = contrastRatio(palette.action, palette.actionText);
    assert.ok(primaryActionContrast >= 4.5,
      `${palette.theme}: primary action contrast ${primaryActionContrast.toFixed(3)}:1 (${palette.actionText} on ${palette.action})`);
    assert.ok(contrastRatio(palette.batchSurface, palette.batchIconStroke) >= 3, `${palette.theme}: batch icon contrast`);
  }
  await window.webContents.executeJavaScript('document.querySelector("[data-preview=sand]").click()');
  await waitFor(window, `document.querySelector('#themeSelect').value === 'sand' &&
    document.querySelector('#themePreviews [aria-pressed=true]').dataset.preview === 'sand'`);
  await window.webContents.executeJavaScript('document.querySelector("[data-tab=monitor]").click()');
  await waitFor(window, 'document.getElementById("terminalLogBody").textContent.includes("暂无运行日志") && document.querySelector("[data-logfilter=tool]").disabled');
  await window.webContents.executeJavaScript('document.querySelector("[data-tab=triage]").click()');
  await waitFor(window, 'document.getElementById("triageList").hidden && document.getElementById("harborDeliveryEmpty").textContent.includes("暂无验收结果") && !document.getElementById("deliveryReviewDialog").open');
  await window.webContents.executeJavaScript('document.querySelector("#harborDeliveryEmpty [data-empty-action]").click()');
  await waitFor(window, 'document.querySelector("[data-tab=queue]").getAttribute("aria-current") === "true"');
  await window.webContents.executeJavaScript('document.getElementById("toggleShiftBtn").click()');
  await waitFor(window, 'document.querySelector("#projectSelect").value === "local-setup" && !document.querySelector("#toggleShiftBtn").disabled');
  assert.equal(pickerCalls, 1);
  await waitFor(window, 'document.querySelector("#badgeQueueCount")?.textContent === "0"');
  await assertNoCostContent(window);
  await window.webContents.executeJavaScript('document.getElementById("editExecutionSettings").click()');
  await waitFor(window, `state.activeTab === 'settings' && document.querySelector('#view-settings #cfgVerifyCmd').getClientRects().length > 0`);
  await window.webContents.executeJavaScript('document.getElementById("returnToQueue").click()');
  await waitFor(window, `state.activeTab === 'queue' && document.getElementById('executionLimits').textContent.includes('并发上限') && !document.getElementById('cfgVerifyCmd').getClientRects().length`);
  await window.webContents.executeJavaScript(`{
    document.querySelector('[data-tab=monitor]').click();
    document.querySelector('[data-tab=queue]').click();
  }`);
  await waitFor(window, `!document.querySelector('#view-settings #cfgVerifyCmd').getClientRects().length`);
  await assertWorkbenchLayout(window, 1024);
  await window.webContents.executeJavaScript(`{
    const selector = document.getElementById('projectSelect');
    selector.value = 'pick-local';
    selector.dispatchEvent(new Event('change'));
  }`);
  await waitFor(window, 'document.querySelector("#badgeQueueCount")?.textContent === "0" && document.querySelector("#projectSelect").value === "local"');
  assert.equal(await window.webContents.executeJavaScript('document.getElementById("projectSelect").title'), `本地 · ${repositoryName} (main)`);
  await window.webContents.executeJavaScript(`switchTab('team')`);
  await waitFor(window, `['复制为个人角色', 'Product Manager', 'Test Automation Engineer', 'SRE / Release Reviewer']
    .every(label => document.getElementById('view-team').textContent.includes(label))`);
  await assertWorkbenchLayout(window, 1024);
  await assertWorkbenchLayout(window, 720);
  await window.webContents.executeJavaScript(`{
    Array.from(document.querySelectorAll('#view-team button')).find(button => button.textContent === '复制为个人角色').click();
    const name = document.querySelector('#view-team input[name=name]');
    name.value = 'Smoke Planner';
    name.dispatchEvent(new Event('input'));
    document.querySelector('#view-team form').requestSubmit();
  }`);
  await waitFor(window, `document.querySelector('#view-team [data-team-draft-status]').textContent.includes('全局定义已保存')`);
  const teamDefinition = await window.webContents.executeJavaScript(`(async () => {
    const catalog = await desktop.loadTeam();
    if (catalog.projects[activeRepo.repoPath]) throw new Error('Saving a role must not authorize any project');
    return catalog.roles.find(role => role.name === 'Smoke Planner');
  })()`);
  assert.equal(teamDefinition.preset, false);
  assert.equal(teamDefinition.kind, 'plan');
  await window.webContents.executeJavaScript(`{
    Array.from(document.querySelectorAll('#view-team button')).find(button => button.textContent === '当前项目授权').click();
    const dialog = document.getElementById('aiTeamProjectAccess');
    for (const label of dialog.querySelectorAll('label')) {
      if (label.textContent.includes('Smoke Planner') || label.textContent.includes('Codex CLI') || label.textContent.includes('读取项目文件')) {
        const input = label.querySelector('input[type=checkbox]');
        if (input) { input.checked = true; input.dispatchEvent(new Event('change')); }
      }
    }
    dialog.querySelector('form').requestSubmit();
  }`);
  await waitFor(window, `!document.getElementById('aiTeamProjectAccess') && aiTeam.getRoles('plan').some(role => role.name === 'Smoke Planner')`);
  assert.equal(await window.webContents.executeJavaScript(`aiTeam.getRoles('plan').some(role => role.id === 'preset-product-manager')`), false);
  const rolePreview = await window.webContents.executeJavaScript(`(() => {
    const role = aiTeam.getRoles('plan').find(entry => entry.name === 'Smoke Planner');
    const preview = createLocalTask({id:'role-preview', title:'Role preview', prompt:'No execution', roleId:role.id});
    return {roleId:preview.roleId, roleVersion:preview.roleVersion, provider:preview.provider, count:state.tasks.length};
  })()`);
  assert.equal(rolePreview.roleId, teamDefinition.id);
  assert.equal(rolePreview.roleVersion, 1);
  assert.equal(rolePreview.count, 0);
  await assertNoCostContent(window);
  await window.webContents.executeJavaScript(`switchTab('queue')`);
  const savedDraft = await window.webContents.executeJavaScript(`(async () => {
    switchTab('requirements');
    Array.from(document.querySelectorAll('#requirementsContent button')).find(button => button.textContent === '新建需求').click();
    const editor = document.getElementById('requirementEditor');
    const transfer = new DataTransfer();
    transfer.items.add(new File(['- [x] 完成项\\n- [ ] 导出'], '需求.md'));
    const upload = editor.querySelector('input[type=file]');
    upload.files = transfer.files;
    await upload.onchange();
    const [, , goal, scope, exclusions, criteria] = editor.querySelectorAll('textarea');
    goal.value = '同步筛选';
    scope.value = '订单';
    exclusions.value = '不改接口';
    criteria.value = '数量一致\\n排序一致';
    const originalConfirm = window.confirm;
    let confirmation;
    try {
      window.confirm = message => { confirmation = message; return false; };
      editor.querySelector('button').click();
    } finally { window.confirm = originalConfirm; }
    Array.from(editor.querySelectorAll('button')).find(button => button.textContent === '保存草稿，不入队').click();
    const saved = await desktop.loadState();
    const queue = saved.repositories[saved.selectedRepo].queue;
    switchTab('queue');
    return { confirmation, version: queue.workbench.requirements[0].versions[0], taskCount: queue.tasks.length };
  })()`);
  assert.match(savedDraft.confirmation, /Codex CLI.*gpt-6\.1-sol/);
  assert.doesNotMatch(savedDraft.confirmation, /预算|额度/);
  assert.equal(savedDraft.taskCount, 0);
  assert.equal(savedDraft.version.source, '本地文件 · 需求.md');
  assert.equal(savedDraft.version.original, '- [x] 完成项\n- [ ] 导出');
  assert.equal(savedDraft.version.goal, '同步筛选');
  assert.equal(savedDraft.version.scope, '订单');
  assert.equal(savedDraft.version.exclusions, '不改接口');
  assert.deepEqual(savedDraft.version.sharedCriteria, ['数量一致', '排序一致']);
  assert.deepEqual(savedDraft.version.plan.map(item => item.title), ['导出']);
  await waitFor(window, `!document.getElementById('requirementEditor')`);
  await window.webContents.executeJavaScript(`{
    switchTab('requirements');
    document.querySelector('#requirementsContent [data-requirement-open]').click();
  }`);
  await waitFor(window, `document.querySelector('#requirementsContent .harbor-requirement-detail-dialog[open]')?.textContent.includes('原文：- [x] 完成项')`);
  const revision = await window.webContents.executeJavaScript(`(async () => {
    const detail = document.querySelector('#requirementsContent .harbor-requirement-detail-dialog[open]');
    Array.from(detail.querySelectorAll('button')).find(button => button.textContent === '编辑需求 / 手工拆单').click();
    const editor = document.getElementById('requirementEditor');
    editor.querySelector('textarea').value = '新版导出';
    Array.from(editor.querySelectorAll('button')).find(button => button.textContent === '保存新版本，不入队').click();
    const saved = await desktop.loadState();
    const queue = saved.repositories[saved.selectedRepo].queue;
    document.querySelector('#requirementsContent [data-requirement-open]').click();
    const revisedDetail = document.querySelector('#requirementsContent .harbor-requirement-detail-dialog[open]');
    const labels = Array.from(revisedDetail.querySelectorAll(':scope > details > summary'), summary => summary.textContent);
    revisedDetail.close();
    switchTab('queue');
    return { labels, versions: queue.workbench.requirements[0].versions, count: queue.tasks.length };
  })()`);
  assert.deepEqual(revision.versions[0], savedDraft.version);
  assert.equal(revision.versions[1].original, '新版导出');
  assert.match(revision.labels[0], /当前版本 v2 · 待确认/);
  assert.match(revision.labels[1], /历史版本 v1/);
  assert.equal(revision.count, 0);
  const iconsAfterSettingsEdit = await window.webContents.executeJavaScript(`(() => {
    document.querySelector('.conc-btn[data-conc="2"]').click();
    const shiftIcon = document.querySelector('#toggleShiftBtn svg.lucide-play');
    return {
      shift: Boolean(shiftIcon && shiftIcon.getBoundingClientRect().width >= 16),
      awake: Boolean(document.querySelector('#awakeLabel svg.lucide-coffee')),
      batch: Boolean(document.querySelector('#openBatchModalBtn svg.lucide-clipboard-paste')),
      monitor: Boolean(document.querySelector('#terminalLogBody svg.lucide-terminal')),
    };
  })()`);
  assert.deepEqual(iconsAfterSettingsEdit, { shift: true, awake: true, batch: true, monitor: true });
  await assertWorkbenchLayout(window, 1360);
  await assertWorkbenchLayout(window, 1024);
  await assertWorkbenchLayout(window, 720);
  await window.webContents.executeJavaScript(`{
    switchTab('project');
    Array.from(document.querySelectorAll('#view-project button')).find(button => button.textContent === '技术栈与知识库').click();
    const knowledge = document.querySelector('#projectKnowledgeModal form');
    knowledge.elements.techStack.value = 'fixture-stack-v1';
    knowledge.elements.conventions.value = 'fixture-business-rule';
    knowledge.requestSubmit();
  }`);
  await waitFor(window, `!document.getElementById('projectKnowledgeModal') && document.getElementById('view-project').textContent.includes('fixture-stack-v1')`);
  await window.webContents.executeJavaScript(`{
    switchTab('queue');
    const verifyCommand = document.getElementById('cfgVerifyCmd');
    verifyCommand.value = 'grep -q "smoke test result" result.txt';
    verifyCommand.dispatchEvent(new Event('input'));
    document.getElementById('toggleAwakeBtn').click();
    document.getElementById('openNewTaskModalBtn').click();
    const form = document.getElementById('newTaskForm');
    form.elements.title.value = 'Smoke task';
    form.elements.provider.value = 'claude';
    form.elements.model.value = ' gpt-6.1-sol ';
    form.elements.prompt.value = 'Write a local fixture';
    form.requestSubmit();
    for (const field of ['budget', 'spent', 'shiftCostUsd', 'shiftCostUnknown', 'reviewCostUsd', 'costUnknown']) {
      if (Object.hasOwn(state.tasks[0], field)) throw new Error('New tasks must not carry legacy cost fields: ' + field);
    }
    Object.assign(state, { totalBudget: 0, budgetTripped: true, pauseUnknown: true });
    Object.assign(state.tasks[0], { budget: 0, costUnknown: true });
    showProjectKnowledge();
    const knowledge = document.querySelector('#projectKnowledgeModal form');
    knowledge.elements.techStack.value = 'fixture-stack-v2';
    knowledge.requestSubmit();
    document.getElementById('toggleShiftBtn').click();
  }`);
  await waitFor(window, `document.querySelector('#storageWarning').textContent.includes('ENOSPC fixture') &&
    inFlight.size === 0 && state.tasks[0].status === 'queued'`);
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
  assert.equal(loadSavedTasks()[0].status, 'queued');
  simulateDiskFull = false;
  await window.webContents.executeJavaScript('document.querySelector("#retrySave").click()');
  await waitFor(window, 'backgroundActive && state.tasks[0].processInfo?.phase === "agent"');
  const originalPid = loadSavedTasks()[0].processInfo.pid;
  const connected = once(window.webContents, 'did-finish-load');
  window.reload();
  await connected;
  await waitFor(window, 'modeReady && backgroundActive');
  assert.equal(loadSavedTasks()[0].processInfo.pid, originalPid);
  const recoveredWindow = once(window.webContents, 'did-finish-load');
  window.webContents.forcefullyCrashRenderer();
  await recoveredWindow;
  await waitFor(window, 'modeReady && backgroundActive');
  assert.equal(loadSavedTasks()[0].processInfo.pid, originalPid);
  await waitFor(window, 'document.querySelector("#badgeTriageCount")?.textContent === "1"');
  assert.equal(Object.hasOwn(loadSavedTasks()[0], 'spent'), false);
  assert.equal(loadSavedTasks()[0].status, 'ready_for_review', 'Legacy budget values and unknown costs do not stop execution');
  await assertNoCostContent(window);
  assert.equal(await window.webContents.executeJavaScript(`document.getElementById('executionLimits').textContent`),
    '并发上限 2 · 07:30 停止派发 · 已设置检查命令');
  assert.equal(loadSavedTasks()[0].runs[0].projectContext.version, 1);
  await window.webContents.executeJavaScript(`switchTab('project')`);
  await waitFor(window, `document.querySelector('#view-project details').textContent.includes('fixture-stack-v1') && getProjectContextSnapshot().version === 2`);
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 2);
  await window.webContents.executeJavaScript('document.querySelector("[data-tab=monitor]").click()');
  await waitFor(window, 'document.querySelector("#monitorRunList button") !== null');
  await assertWorkbenchLayout(window, 1024);
  await window.webContents.executeJavaScript('document.querySelector("[data-tab=triage]").click()');
  await waitFor(window, 'document.querySelector("#triageList [data-sel-triage]") !== null && !document.getElementById("deliveryReviewDialog").open');
  await assertWorkbenchLayout(window, 1024);
  await assertWorkbenchLayout(window, 720);
  await window.webContents.executeJavaScript('document.querySelector("#triageList [data-sel-triage]").click()');
  await waitFor(window, 'document.getElementById("deliveryReviewDialog").open && document.getElementById("deliveryReviewDialog").parentElement === document.body && document.getElementById("triageDetail").textContent.includes("+smoke test result")');
  await window.webContents.executeJavaScript(`{
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', metaKey: true }));
    document.getElementById('discardTaskBtn').click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    document.getElementById('cancelDiscardBtn').click();
  }`);
  assert.equal(reviewConfirmations.length, 0);
  const [readyTask] = loadSavedTasks();
  assert.equal(readyTask.model, 'gpt-6.1-sol');
  await window.webContents.executeJavaScript('document.getElementById("approveTaskBtn").click()');
  await waitFor(window, '!document.getElementById("approveTaskBtn").disabled');
  assert.equal(reviewConfirmations.length, 1);
  assert.match(reviewConfirmations[0].detail, /本地分支 main/);
  assert.equal(fs.existsSync(path.join(repoDirectory, 'result.txt')), false);
  assert.equal(fs.existsSync(readyTask.worktree.worktreePath), true);
  await window.webContents.executeJavaScript('document.getElementById("approveTaskBtn").click()');
  await waitFor(window, 'document.getElementById("triageDetail").textContent.includes("已合入本地")');
  assert.equal(git('branch', '--show-current').trim(), 'main');
  assert.equal(git('rev-parse', 'HEAD').trim(), readyTask.commitSha);
  assert.equal(fs.readFileSync(path.join(repoDirectory, 'result.txt'), 'utf8'), 'smoke test result\n');
  assert.equal(fs.existsSync(readyTask.worktree.worktreePath), false);
  const [mergedTask] = loadSavedTasks();
  assert.equal(mergedTask.status, 'merged');
  assert.equal(mergedTask.worktree, null);
  await window.webContents.executeJavaScript('document.querySelector("#deliveryReviewDialog [data-shell-action=delivery-close]").click()');
  await waitFor(window, '!document.getElementById("deliveryReviewDialog").open');
  await window.webContents.executeJavaScript('document.querySelector("[data-tfilter=ready_for_review]").click()');
  await waitFor(window, `document.getElementById('triageList').hidden &&
    document.getElementById('harborDeliveryEmpty').textContent.includes('当前筛选下没有任务') &&
    !document.getElementById('deliveryReviewDialog').open &&
    document.querySelector('[data-tfilter=all] [data-filter-count]').textContent === '1' &&
    document.querySelector('[data-tfilter=ready_for_review] [data-filter-count]').textContent === '0'`);
  await window.webContents.executeJavaScript('document.querySelector("#harborDeliveryEmpty [data-empty-action]").click()');
  await waitFor(window, `!document.getElementById('triageList').hidden &&
    document.querySelector('#triageList [data-sel-triage]') !== null &&
    document.activeElement.dataset.tfilter === 'all'`);
  await window.webContents.executeJavaScript('document.querySelector("#triageList [data-sel-triage]").click()');
  await waitFor(window, 'document.getElementById("deliveryReviewDialog").open && document.getElementById("triageDetail").textContent.includes("已合入本地")');
  await window.webContents.executeJavaScript('document.querySelector("#deliveryReviewDialog [data-shell-action=delivery-close]").click()');
  await window.webContents.executeJavaScript(`{
    const selector = document.getElementById('projectSelect');
    selector.value = 'saas-billing-web';
    selector.dispatchEvent(new Event('change'));
  }`);
  await waitFor(window, 'document.querySelector("#badgeQueueCount")?.textContent === "4"');
  const reloaded = once(window.webContents, 'did-finish-load');
  window.reload();
  await reloaded;
  await waitFor(window, 'document.querySelector("#projectSelect")?.value === "local" && document.getElementById("triageDetail").textContent.includes("已合入本地")');
  assert.deepEqual(await window.webContents.executeJavaScript('getAiDefaults()'), { provider: 'codex', model: 'gpt-6.1-sol' });
  assert.ok(await window.webContents.executeJavaScript(`document.documentElement.dataset.theme === 'sand' &&
    document.documentElement.dataset.scheme === 'light' && document.getElementById('themeSelect').value === 'sand'`));
  const modelFieldEnabled = await window.webContents.executeJavaScript(`{
    document.querySelector('[data-tab=queue]').click();
    document.getElementById('openNewTaskModalBtn').click();
    const form = document.getElementById('newTaskForm');
    if (form.elements.provider.value !== 'codex') throw new Error('New tasks must default to Codex');
    form.elements.provider.dispatchEvent(new Event('change'));
    !document.getElementById('taskModelField').hidden && !form.elements.model.disabled;
  }`);
  assert.ok(modelFieldEnabled);
  await window.webContents.executeJavaScript(`{
    const form = document.getElementById('newTaskForm');
    form.elements.title.value = 'Codex model smoke task';
    form.elements.prompt.value = 'Write the requested model to a fixture';
    form.elements.model.value = ' gpt-6.1-sol ';
    form.requestSubmit();
    const verifyCommand = document.getElementById('cfgVerifyCmd');
    verifyCommand.value = 'grep -Fxq -- --model=gpt-6.1-sol codex-model.txt';
    verifyCommand.dispatchEvent(new Event('input'));
    window.confirm = () => true;
    document.getElementById('toggleShiftBtn').click();
  }`);
  await waitFor(window, 'document.querySelector("[data-sel-triage=T-02]") !== null');
  await window.webContents.executeJavaScript(`{
    document.querySelector('[data-tab=triage]').click();
    document.querySelector('[data-sel-triage=T-02]').click();
  }`);
  await waitFor(window, 'document.getElementById("triageDetail").textContent.includes("+--model=gpt-6.1-sol")');
  await assertNoCostContent(window);
  const [, codexTask] = loadSavedTasks();
  assert.equal(codexTask.model, 'gpt-6.1-sol');
  assert.equal(codexTask.status, 'ready_for_review');
  await waitFor(window, '!state.shiftActive && !inFlight.size');
  const orchestration = await window.webContents.executeJavaScript(`(() => {
    document.querySelector('[data-tab=queue]').click();
    document.getElementById('crossReviewButton').click();
    const settings = document.getElementById('crossReviewSettings');
    const disabledByDefault = !settings.querySelector('[name=enabled]').checked;
    if (settings.querySelector('[name=provider]').value !== 'codex' || settings.querySelector('[name=model]').value !== 'gpt-6.1-sol') throw new Error('Review must use global AI defaults');
    settings.querySelector('.modal-close').click();
    document.getElementById('fallbackButton').click();
    const fallback = document.querySelector('dialog[open]');
    const requiresConsent = !fallback.querySelector('[name=consent]').checked;
    fallback.close();
    document.getElementById('plannerButton').click();
    const planner = document.querySelector('dialog[open]');
    planner.querySelector('textarea').value = JSON.stringify([{id:'A',title:'A'},{id:'B',title:'B'},{id:'C',title:'C',dependsOn:['A','B']}]);
    planner.querySelector('[data-preview]').click();
    const preview = planner.querySelector('pre').textContent;
    const beforeConfirm = state.tasks.length;
    planner.querySelector('[data-confirm]').click();
    planner.close();
    return { disabledByDefault, requiresConsent, beforeConfirm, parents: state.tasks.at(-1).dependsOn, preview, active: state.shiftActive };
  })()`);
  assert.ok(orchestration.disabledByDefault && orchestration.requiresConsent);
  assert.match(orchestration.preview, /A \+ B → C/);
  assert.equal(orchestration.beforeConfirm, 2);
  assert.deepEqual(orchestration.parents, ['T-03', 'T-04']);
  assert.equal(orchestration.active, false);
  const previousTaskRuns = await window.webContents.executeJavaScript('state.tasks.map(task => task.runs?.length || 0)');
  await window.webContents.executeJavaScript(`{
    const panel = document.getElementById('taskExecutionPanel');
    panel.querySelectorAll('input[type=checkbox]')[2].click();
    panel.querySelectorAll('input[type=checkbox]')[1].click();
    const mode = panel.querySelector('select');
    mode.value = 'daily';
    mode.dispatchEvent(new Event('change'));
    const startTime = panel.querySelector('input[type=datetime-local]');
    startTime.value = '2099-01-01T13:00';
    startTime.dispatchEvent(new Event('input'));
    const repeats = panel.querySelector('input[type=number]');
    repeats.value = '2';
    repeats.dispatchEvent(new Event('input'));
    document.getElementById('toggleShiftBtn').click();
  }`);
  await waitFor(window, 'backgroundActive && activeSchedule?.remaining === 2 && !startingShift');
  assert.deepEqual(await window.webContents.executeJavaScript('[...activeTaskSelection]'), ['T-03']);
  await window.webContents.executeJavaScript(`{
    switchTab('requirements');
    document.querySelector('#requirementsContent [aria-label="展开或收起快速录入"]').click();
    document.querySelector('#requirementsContent textarea').value = '计划等待期另存';
    document.querySelector('#requirementsContent .harbor-requirement-quick-save').click();
    switchTab('queue');
  }`);
  for (const [label, condition] of [['暂停计划', 'activeSchedule?.paused'], ['恢复计划', 'activeSchedule?.paused === false'], ['取消计划', '!backgroundActive']]) {
    await window.webContents.executeJavaScript(`Array.from(document.querySelectorAll('#taskExecutionPanel button')).find(button => button.textContent === '${label}').click()`);
    await waitFor(window, condition);
  }
  assert.deepEqual(loadSavedTasks().map(task => task.runs?.length || 0), previousTaskRuns);
  assert.deepEqual(loadSavedTasks().slice(2).map(task => task.status), ['queued', 'queued', 'queued']);
  await window.webContents.executeJavaScript(`switchTab('requirements')`);
  await waitFor(window, `document.querySelector('#requirementsContent').textContent.includes('计划等待期另存') && !getWorkbenchData().requirements.some(item => item.title === '计划等待期另存')`);
  await assertNoCostContent(window);
  assert.deepEqual(rendererErrors, []);
  console.log('NightShift Electron smoke test passed');
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
