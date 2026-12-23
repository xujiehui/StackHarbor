'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { readRules } = require('../src/project-rules');

async function fixture(context) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nightshift-rules-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('仅预览指定规则，跳过链接、超限文件和其他内容', async context => {
  const root = await fixture(context);
  const directory = path.join(root, '.cursor/rules');
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(root, 'AGENTS.md'), '规范');
  await fs.writeFile(path.join(root, 'CLAUDE.md'), '文'.repeat(12000));
  await fs.writeFile(path.join(root, '.env'), 'secret');
  await fs.symlink(path.join(root, '.env'), path.join(directory, 'link.mdc'));
  await fs.writeFile(path.join(directory, 'rule.mdc'), 'cursor');
  await fs.writeFile(path.join(directory, 'ignore.js'), 'ignore');
  const { files, warnings } = await readRules(root);
  assert.deepEqual(files.map(file => file.content).sort(), ['cursor', '规范']);
  assert.equal(warnings.length, 2);
});

test('拒绝链接仓库，跳过链接规则目录，限制总字节', async context => {
  const root = await fixture(context);
  const directory = path.join(root, 'other');
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'private.mdc'), 'private');
  await fs.mkdir(path.join(root, '.cursor'));
  const rules = path.join(root, '.cursor/rules');
  await fs.symlink(directory, rules);
  await assert.rejects(readRules(rules));
  assert.equal((await readRules(root)).files.length, 0);
  await fs.unlink(rules);
  await fs.mkdir(rules);
  for (let index = 0; index < 4; index++) await fs.writeFile(path.join(rules, `${index}.mdc`), 'a'.repeat(32768));
  assert.equal((await readRules(root)).files.length, 3);
});

async function renderer() {
  const settings = { globalRules: '全局内容', '/repo': { rules: '项目内容', routes: { 'codex:fix': 'mapped' } } };
  const sandbox = {
    activeRepo: { repoPath: '/repo' }, demoMode: false, settings, state: { activeTab: 'queue' },
    getAiDefaults: provider => ({ provider: provider || 'codex', model: '' }),
    localStorage: {
      getItem: () => JSON.stringify(settings),
      setItem: (key, value) => Object.assign(settings, JSON.parse(value)),
    },
  };
  const source = await fs.readFile(require.resolve('../src/renderer/project-settings.js'), 'utf8');
  vm.runInNewContext(source, sandbox);
  return sandbox;
}

test('手动模型优先，按工具、类型、仓库路由；未配置沿用默认', async () => {
  const sandbox = await renderer();
  const task = { provider: 'codex', taskType: 'fix' };
  assert.equal(sandbox.applyTaskSettings(task).model, 'mapped');
  assert.equal(sandbox.applyTaskSettings({ ...task, model: 'manual' }).model, 'manual');
  assert.equal(sandbox.applyTaskSettings({ ...task, provider: 'claude' }).model, '');
  assert.equal(sandbox.applyTaskSettings({ ...task, taskType: 'docs' }).model, '');
  sandbox.activeRepo.repoPath = '/other';
  assert.equal(sandbox.applyTaskSettings(task).model, '');
  assert.equal(sandbox.applyTaskSettings(task).timeoutMin, 25);
  sandbox.getAiDefaults = provider => ({ provider: provider || 'codex', model: 'global-model' });
  assert.equal(sandbox.applyTaskSettings(task).model, 'global-model');
  sandbox.activeRepo.repoPath = '/repo';
  assert.equal(sandbox.applyTaskSettings(task).model, 'mapped');
  assert.equal(sandbox.applyTaskSettings({ ...task, model: 'explicit-model' }).model, 'explicit-model');
});

test('入队保存三层规范，重试复用快照，不污染演示与旧任务', async () => {
  const sandbox = await renderer();
  const task = Object.freeze({ taskRules: '任务内容', verifyCmd: 'npm test', timeoutMin: 5 });
  const queued = sandbox.applyTaskSettings(task);
  assert.equal(queued.verifyCmd, 'npm test');
  assert.equal(queued.timeoutMin, 5);
  const rules = sandbox.provideDevelopmentRules(queued);
  assert.match(rules, /全局内容.*项目内容.*任务内容/s);
  sandbox.settings['/repo'].rules = '修改后';
  assert.equal(sandbox.provideDevelopmentRules(queued), rules);
  assert.equal(sandbox.provideDevelopmentRules(task), '');
  sandbox.demoMode = true;
  assert.equal(sandbox.applyTaskSettings(task), task);
  assert.equal(sandbox.provideDevelopmentRules(queued), '');
});

function mockProjectForms(sandbox) {
  const modals = { taskTemplate: { options: [] } };
  sandbox.Option = class {};
  sandbox.document = {
    getElementById: name => modals[name],
    body: { append(modal) { modals[modal.id] = modal; } },
    createElement() {
      const form = { elements: {}, querySelector: () => ({ querySelector() {}, querySelectorAll: () => [] }) };
      return {
        form, setAttribute() {}, showModal() {}, close() { this.onclose(); }, remove() { delete modals[this.id]; },
        querySelector: () => form,
        set innerHTML(html) {
          for (const [, name] of html.matchAll(/name="([^"]+)"/g)) form.elements[name] = { value: '', add() {} };
        },
      };
    },
  };
  return modals;
}

test('知识库按仓库入队，旧设置保存不覆盖版本，历史只读且保留编辑草稿', async () => {
  const sandbox = await renderer();
  const modals = mockProjectForms(sandbox);
  const submit = form => form.onsubmit({ preventDefault() {} });
  assert.equal(sandbox.getProjectContextSnapshot(), null);
  assert.ok(!('projectContext' in sandbox.applyTaskSettings({})));
  sandbox.showProjectSettings();
  const settings = modals.projectSettingsModal.form;
  settings.elements.knowledge.onclick();
  const first = modals.projectKnowledgeModal.form;
  first.elements.techStack.value = ' Vue ';
  first.elements.background.value = '订单';
  first.elements.conventions.value = '分';
  first.elements.decisions.value = '离线';
  submit(first);
  const queued = sandbox.applyTaskSettings({});
  assert.deepEqual({ ...queued.projectContext }, { version: 1, techStack: 'Vue', background: '订单', conventions: '分', decisions: '离线' });
  assert.doesNotMatch(queued.developmentRules, /Vue|订单/);
  sandbox.showProjectKnowledge();
  modals.projectKnowledgeModal.form.elements.techStack.value = 'React';
  submit(modals.projectKnowledgeModal.form);
  submit(settings);
  assert.equal(sandbox.getProjectContextSnapshot().version, 2);
  assert.equal(sandbox.settings.globalRules, '全局内容');
  assert.equal(queued.projectContext.techStack, 'Vue');
  sandbox.showProjectKnowledge();
  const controls = modals.projectKnowledgeModal.form.elements;
  controls.techStack.value = '草稿';
  controls.techStack.oninput();
  controls.version.value = '1';
  controls.version.onchange();
  assert.equal(controls.techStack.value, 'Vue');
  assert.ok(controls.techStack.readOnly && controls.save.disabled);
  controls.version.value = '';
  controls.version.onchange();
  assert.equal(controls.techStack.value, '草稿');
  sandbox.activeRepo.repoPath = '/other';
  submit(modals.projectKnowledgeModal.form);
  assert.equal(sandbox.getProjectContextSnapshot(), null);
  sandbox.activeRepo.repoPath = '/repo';
  sandbox.demoMode = true;
  assert.equal(sandbox.getProjectContextSnapshot(), null);
  sandbox.demoMode = false;
  assert.equal(sandbox.getProjectContextSnapshot().techStack, 'React');
  sandbox.showProjectKnowledge();
  const clear = modals.projectKnowledgeModal.form;
  for (const key of ['techStack', 'background', 'conventions', 'decisions']) clear.elements[key].value = ' ';
  submit(clear);
  assert.equal(sandbox.getProjectContextSnapshot(), null);
  assert.ok(!('projectContext' in sandbox.applyTaskSettings({})));
  assert.equal(sandbox.settings['/repo'].knowledgeVersions.length, 3);
});

test('项目模板保存并恢复执行设置，不覆盖内置模板，关闭表单后批量任务不读草稿', async () => {
  const sandbox = await renderer();
  const values = { templateName: '测试', prompt: '运行测试', provider: 'codex', model: 'manual', retries: '0',
    taskType: 'fix', timeoutMin: '12', verifyCmd: 'npm test', taskRules: '边界', title: '' };
  const controls = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, {
    value, add() {}, addEventListener() {}, reportValidity: () => true,
  }]));
  controls.saveTemplate = {};
  controls.deleteTemplate = {};
  const template = {
    options: [{ value: 'fix', textContent: '修复缺陷' }], add(option) { this.options.push(option); },
    querySelectorAll: () => [], addEventListener(event, handler) { this.change = handler; },
  };
  let hidden = false;
  const elements = { taskTemplate: template, newTaskForm: { elements: controls, insertBefore() {} },
    newTaskModal: { classList: { contains: () => hidden } } };
  sandbox.document = { getElementById: name => elements[name], createElement: () => ({}), addEventListener() {} };
  sandbox.MutationObserver = class { observe() {} };
  sandbox.Option = class { constructor(text, value) { this.value = value; this.dataset = {}; } };
  sandbox.showToast = () => {};
  sandbox.bindProjectSettings();
  controls.saveTemplate.onclick();
  controls.saveTemplate.onclick();
  assert.equal(sandbox.settings['/repo'].templates.length, 1);
  assert.equal(template.options[0].value, 'fix');
  for (const key of Object.keys(values)) controls[key].value = '';
  template.value = template.options[1].value;
  template.change();
  for (const [key, value] of Object.entries(values)) assert.equal(controls[key].value, key === 'title' ? '测试' : value);
  assert.equal(sandbox.applyTaskSettings({}).timeoutMin, 12);
  hidden = true;
  assert.equal(sandbox.applyTaskSettings({}).verifyCmd, '');
});
