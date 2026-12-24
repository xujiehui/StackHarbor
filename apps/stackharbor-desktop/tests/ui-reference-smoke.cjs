'use strict';

const assert = require('node:assert/strict');
const fileSystem = require('node:fs');
const operatingSystem = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

const fixtureDirectory = fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), 'stackharbor-ui-reference-'));
const rendererFilename = path.join(__dirname, '../src/renderer/index.html');
const referenceFilename = process.env.STACKHARBOR_UI_REFERENCE;
const keepScreenshots = process.env.STACKHARBOR_UI_KEEP_SCREENSHOTS === '1';
app.setPath('userData', fixtureDirectory);
app.dock?.hide();
app.on('window-all-closed', () => {});

const rendererErrors = [];
function createWindow() {
  const window = new BrowserWindow({ show: false, width: 1360, height: 860, useContentSize: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  window.webContents.on('console-message', event => {
    if (event.level === 'error') rendererErrors.push(event.message);
  });
  return window;
}

async function waitFor(window, expression) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (await window.webContents.executeJavaScript(expression)) return;
    await delay(50);
  }
  throw new Error(`UI condition not satisfied: ${expression}\n${rendererErrors.join('\n')}`);
}

async function capture(window, name) {
  if (!keepScreenshots) return;
  await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  fileSystem.writeFileSync(path.join(fixtureDirectory, `${name}.png`), (await window.webContents.capturePage()).toPNG());
}

async function measureShell(window, reference = false) {
  return window.webContents.executeJavaScript(`(() => {
    const measure = selector => {
      const element = document.querySelector(selector);
      const rectangle = element.getBoundingClientRect();
      const styles = getComputedStyle(element);
      return { x: rectangle.x, y: rectangle.y, width: rectangle.width, height: rectangle.height,
        background: styles.backgroundColor, color: styles.color, radius: styles.borderRadius };
    };
    return { header: measure('${reference ? 'header' : '.app-header'}'),
      sidebar: measure('${reference ? 'aside' : '.app-sidebar'}'),
      footer: measure('${reference ? 'footer' : '.harbor-statusbar'}'),
      hero: measure('${reference ? '.hero' : '.overview-hero'}'),
      title: measure('${reference ? '.title h1' : '.overview-title h1'}') };
  })()`);
}

async function run() {
  const window = createWindow();
  await window.loadFile(rendererFilename);
  await waitFor(window, 'typeof navigateHarborPage === "function" && document.querySelector(".overview-hero")');
  assert.equal(await window.webContents.executeJavaScript('Boolean(window.nightshiftDesktop)'), false,
    'UI validation must not connect to the real desktop engine or user data');

  if (referenceFilename) {
    const referenceWindow = createWindow();
    await referenceWindow.loadFile(referenceFilename);
    await referenceWindow.webContents.executeJavaScript('go("home")');
    await waitFor(referenceWindow, 'Boolean(document.querySelector(".hero"))');
    const actual = await measureShell(window);
    const expected = await measureShell(referenceWindow, true);
    for (const component of ['header', 'sidebar', 'footer', 'hero', 'title']) {
      for (const dimension of ['x', 'y', 'width', 'height']) {
        assert.ok(Math.abs(actual[component][dimension] - expected[component][dimension]) <= 1,
          `${component}.${dimension}: ${actual[component][dimension]} must match reference ${expected[component][dimension]}`);
      }
      assert.equal(actual[component].background, expected[component].background, `${component} background matches reference`);
      assert.equal(actual[component].color, expected[component].color, `${component} color matches reference`);
    }
    await capture(referenceWindow, 'reference-home');
    referenceWindow.destroy();
    console.log('PASS reference shell, artwork panel and typography geometry');
  }

  // Fixture data is confined to this isolated, preload-free renderer; no task is executed.
  await window.webContents.executeJavaScript(`{
    const statuses = ['queued', 'running', 'needs_human', 'ready_for_review', 'merged'];
    state.tasks = statuses.map((status, index) => ({ id: 'UI-' + (index + 1),
      title: index === 0 ? '队列布局 <b>作为文本显示</b>' : ['排队任务', '运行任务', '受阻任务', '待验收任务', '已合并任务'][index],
      prompt: '仅用于界面验证，不执行任何命令。', provider: index % 2 ? 'claude' : 'codex', model: '',
      status, attempt: 1, retries: 2, duration: '0m 3s', branch: 'nightshift/ui-' + index,
      checkpoint: status === 'running' ? '分析依赖' : '', reason: status === 'needs_human' ? '需要人工核对' : '',
      verify: { test: status === 'needs_human' ? 'fail' : 'pass', diffGuard: 'pass' },
      aiSummary: [], diffs: [], logs: [{ type: 'text', ts: '09:00:00', msg: '界面测试日志' }] }));
    state.workbench = { version: 1, requirements: [], conversations: [] };
    renderAll();
  }`);

  const pages = ['home', 'conversations', 'project', 'requirements', 'queue', 'monitor', 'triage',
    'team', 'ai-settings', 'settings', 'tools', 'themes', 'workflows', 'tutorial', 'index'];
  for (const page of pages) {
    const layout = await window.webContents.executeJavaScript(`(() => {
      navigateHarborPage('${page}');
      const viewport = document.querySelector('.workspace-content');
      const visibleViews = [...document.querySelectorAll('.workspace-view')].filter(element => getComputedStyle(element).display !== 'none');
      return { visible: visibleViews.map(element => element.id), header: document.querySelector('.app-header').getBoundingClientRect().height,
        footer: document.querySelector('.harbor-statusbar').getBoundingClientRect().height,
        sidebar: getComputedStyle(document.querySelector('.app-sidebar')).display,
        overflow: viewport.scrollWidth - viewport.clientWidth,
        titles: [...document.querySelectorAll('#view-${page} h1')].filter(element => element.getClientRects().length > 0).length };
    })()`);
    assert.deepEqual(layout.visible, [`view-${page}`], `${page}: exactly one visible page`);
    assert.equal(layout.header, 48, `${page}: shared 48px header`);
    assert.equal(layout.footer, 27, `${page}: shared 27px statusbar`);
    assert.equal(layout.sidebar, 'flex', `${page}: global sidebar is retained`);
    assert.ok(layout.overflow <= 1, `${page}: no horizontal page overflow`);
    assert.equal(layout.titles, 1, `${page}: one visible page title`);
    await capture(window, `desktop-${page}`);
  }
  console.log(`PASS ${pages.length} pages: shell, single title, navigation and overflow`);

  const filtered = await window.webContents.executeJavaScript(`(() => {
    navigateHarborPage('queue');
    document.querySelector('[data-queue-filter="blocked"]').click();
    const row = document.querySelector('.harbor-task-open');
    const index = row.dataset.promptIndex;
    row.click();
    const expanded = row.getAttribute('aria-expanded');
    document.querySelector('[data-queue-filter="all"]').click();
    return { index, expanded, rows: document.querySelectorAll('.harbor-task-row').length,
      injected: document.querySelectorAll('.harbor-task-title b').length };
  })()`);
  assert.deepEqual(filtered, { index: '2', expanded: 'true', rows: 5, injected: 0 });

  const unreviewedStatus = await window.webContents.executeJavaScript(`(() => {
    navigateHarborPage('triage');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    return state.tasks.find(task => task.id === 'UI-4').status;
  })()`);
  assert.equal(unreviewedStatus, 'ready_for_review', 'Approval shortcut cannot act from the list before opening a review');

  await window.webContents.executeJavaScript('showHarborSearch()');
  await waitFor(window, 'Boolean(document.querySelector("dialog[open] input[type=search]"))');
  const search = await window.webContents.executeJavaScript(`(() => {
    const dialog = document.querySelector('dialog[open]');
    const input = dialog.querySelector('input');
    input.value = 'UI-4';
    input.dispatchEvent(new Event('input'));
    const matches = [...dialog.querySelectorAll('.harbor-search-result')].map(element => element.innerText);
    dialog.querySelector('.harbor-search-result').click();
    return matches;
  })()`);
  assert.equal(search.length, 1);
  assert.match(search[0], /待验收任务/);
  await waitFor(window, 'state.activeTab === "triage" && document.getElementById("deliveryReviewDialog").open');
  await window.webContents.executeJavaScript('document.getElementById("discardTaskBtn").click()');
  await waitFor(window, '!document.getElementById("discardModal").classList.contains("hidden") && !document.getElementById("deliveryReviewDialog").open');
  await window.webContents.executeJavaScript('document.getElementById("cancelDiscardBtn").click()');
  await waitFor(window, 'document.getElementById("deliveryReviewDialog").open && state.tasks[3].status === "ready_for_review"');
  await window.webContents.executeJavaScript('document.getElementById("deliveryReviewDialog").close()');
  console.log('PASS filtered task identity, escaped titles, search and delivery confirmation stacking');

  for (const theme of ['jade', 'midnight', 'ocean', 'dusk', 'paper', 'sage', 'sand']) {
    const applied = await window.webContents.executeJavaScript(`(() => {
      navigateHarborPage('themes');
      const select = document.getElementById('themeSelect');
      select.value = '${theme}';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return { theme: document.documentElement.dataset.theme, scheme: getComputedStyle(document.documentElement).colorScheme,
        selected: document.querySelector('#themePreviews [aria-pressed=true]').dataset.preview };
    })()`);
    assert.deepEqual(applied, { theme, scheme: ['paper', 'sage', 'sand'].includes(theme) ? 'light' : 'dark', selected: theme });
  }
  console.log('PASS seven theme palettes and persisted selection controls');

  for (const width of [1024, 720, 390]) {
    window.setContentSize(width, 780);
    await waitFor(window, `innerWidth === ${width}`);
    for (const page of ['home', 'conversations', 'queue', 'triage', 'team', 'themes']) {
      const overflow = await window.webContents.executeJavaScript(`(() => {
        navigateHarborPage('${page}');
        const viewport = document.querySelector('.workspace-content');
        return Math.max(document.documentElement.scrollWidth - innerWidth, viewport.scrollWidth - viewport.clientWidth);
      })()`);
      assert.ok(overflow <= 1, `${page}: no horizontal overflow at ${width}px (actual ${overflow})`);
    }
    if (width <= 860) {
      await window.webContents.executeJavaScript('handleHarborAction("sidebar")');
      const menu = await window.webContents.executeJavaScript(`(() => {
        const rectangle = document.querySelector('.app-sidebar').getBoundingClientRect();
        return { width: rectangle.width, visible: getComputedStyle(document.querySelector('.app-sidebar')).display };
      })()`);
      assert.deepEqual(menu, { width: 232, visible: 'flex' });
      await window.webContents.executeJavaScript('handleHarborAction("sidebar")');
    }
    await capture(window, `responsive-${width}`);
  }
  console.log('PASS responsive 1024px, 720px and 390px layouts and sidebar drawer');
  assert.deepEqual(rendererErrors, [], 'No renderer errors or CSP failures');
  window.destroy();
}

app.whenReady().then(run).then(() => {
  if (keepScreenshots) console.log(`Screenshots: ${fixtureDirectory}`);
  else fileSystem.rmSync(fixtureDirectory, { recursive: true, force: true });
  console.log('STACKHARBOR UI REFERENCE SMOKE PASSED');
  app.exit(0);
}).catch(error => {
  console.error(error);
  console.error(`UI artifacts: ${fixtureDirectory}`);
  app.exit(1);
});
