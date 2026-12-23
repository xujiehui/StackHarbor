'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const crypto = require('node:crypto');
const { redactSecrets } = require('../src/renderer/privacy');
const builders = require('../src/renderer/ai-team');
const source = readFileSync(require.resolve('../src/renderer/ai-team'), 'utf8');

class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.value = '';
    this.className = '';
    this.disabled = false;
    this.hidden = false;
    this.checked = false;
    this.parent = null;
    this.ownText = '';
  }

  get textContent() { return this.ownText + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.replaceChildren(); this.ownText = String(value); }
  set innerHTML(value) { assert.fail(`团队界面不应通过 innerHTML 插入内容：${value}`); }
  get lastElementChild() { return this.children.at(-1); }
  get classList() {
    return { contains: name => this.className.split(' ').includes(name),
      add: name => { this.className += ` ${name}`; },
      remove: name => { this.className = this.className.split(' ').filter(value => value !== name).join(' '); } };
  }
  get elements() { return Object.fromEntries(this.findAll(element => element.name).map(element => [element.name, element])); }
  append(...elements) { for (const element of elements) { element.parent = this; this.children.push(element); } }
  insertBefore(element, reference) {
    const index = this.children.indexOf(reference);
    element.parent = this;
    this.children.splice(index < 0 ? this.children.length : index, 0, element);
  }
  replaceChildren(...elements) {
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.ownText = '';
    this.append(...elements);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
    this.parent = null;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  findAll(predicate) { return this.children.flatMap(child => [...(predicate(child) ? [child] : []), ...child.findAll(predicate)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    if (selector.startsWith('[')) {
      const [, attribute, expected] = selector.match(/^\[([^=\]]+)(?:=["']?([^"'\]]+)["']?)?\]$/);
      return this.findAll(element => expected === undefined ? Object.hasOwn(element.attributes, attribute) : element.getAttribute(attribute) === expected);
    }
    return this.findAll(element => element.tag === selector);
  }
  addEventListener(name, listener, capture = false) { (this.listeners[name] ||= []).push({ listener, capture }); }
  showModal() { this.open = true; }
  close() { this.open = false; this.onclose?.(); }
  focus() { this.focused = true; }
  setCustomValidity(value) { this.validationMessage = value; }
  async submit() {
    const event = { preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
    const listeners = this.listeners.submit || [];
    for (const { listener } of listeners.filter(entry => entry.capture)) {
      listener(event);
      if (event.stopped) return event;
    }
    const result = this.onsubmit?.(event);
    for (const { listener } of listeners.filter(entry => !entry.capture)) {
      listener(event);
      if (event.stopped) break;
    }
    await result;
    return event;
  }
}

function role(overrides = {}) {
  return { id: 'executor', version: 3, name: '执行工程师', kind: 'execute', instructions: '限定范围完成实现。', input: '已确认需求', output: '提交与报告',
    provider: 'claude', model: 'role-model', permissions: { read: true, write: true, commands: ['npm test'] },
    skillIds: ['skill-check'], mcpTools: [], accountId: 'claude-cli', enabled: true, preset: true, ...overrides };
}

function teamStore(overrides = {}) {
  return { version: 1, revision: 7, roles: [role()],
    skills: [{ id: 'skill-check', version: 2, name: '核对标准', body: '逐项核对已确认标准。', enabled: true }],
    servers: [{ id: 'local-tools', version: 1, name: '本机工具', url: 'http://127.0.0.1:4310/mcp', enabled: true,
      tools: [{ name: 'inspect', description: '检查引用', inputSchema: { type: 'object' }, readOnly: true, bindings: {} }] }],
    accounts: [{ id: 'claude-cli', name: 'Claude 登录来源', source: 'cli', provider: 'claude' },
      { id: 'codex-cli', name: 'Codex 登录来源', source: 'cli', provider: 'codex' }], projects: {}, ...overrides };
}

function fixture(initialStore = teamStore(), repoPath = '/project/one') {
  let savedStore = structuredClone(initialStore);
  const body = new FakeElement('body');
  const root = new FakeElement('div');
  root.id = 'view-team';
  const modal = new FakeElement('div');
  modal.id = 'newTaskModal';
  modal.className = 'app-modal hidden';
  const taskForm = new FakeElement('form');
  taskForm.id = 'newTaskForm';
  for (const [name, value] of [['provider', 'codex'], ['model', ''], ['title', '任务'], ['prompt', '实现需求']]) {
    const input = new FakeElement('input');
    input.name = name;
    input.value = value;
    taskForm.append(input);
  }
  taskForm.append(new FakeElement('div'));
  modal.append(taskForm);
  body.append(root, modal);
  const calls = [];
  const warnings = [];
  const confirmations = [];
  const desktop = {
    async loadTeam() { calls.push({ method: 'loadTeam' }); return structuredClone(savedStore); },
    async saveTeamEntry(kind, input, revision) {
      calls.push({ method: 'saveTeamEntry', kind, input: structuredClone(input), revision });
      const previous = savedStore[kind].find(entry => entry.id === input.id);
      savedStore[kind] = [...savedStore[kind].filter(entry => entry.id !== input.id), { ...structuredClone(input), version: (previous?.version || 0) + 1 }];
      savedStore.revision++;
      return structuredClone(savedStore);
    },
    async saveTeamGrant(project, grant, revision) {
      calls.push({ method: 'saveTeamGrant', project, grant: structuredClone(grant), revision });
      savedStore.projects[project] = { ...structuredClone(grant), version: (savedStore.projects[project]?.version || 0) + 1 };
      savedStore.revision++;
      return structuredClone(savedStore);
    },
    async inspectTeamConnection(provider) { calls.push({ method: 'inspectTeamConnection', provider }); return { ok: true, message: '已检查登录', installed: true, authenticated: true }; },
    async inspectTeamServer(identifier) { calls.push({ method: 'inspectTeamServer', identifier }); return { ok: true, message: '连接可用' }; },
  };
  const document = { body, createElement: tag => new FakeElement(tag), getElementById: identifier => body.findAll(element => element.id === identifier)[0] || null,
    addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); }, listeners: {} };
  const context = { module: { exports: {} }, crypto, URL, structuredClone, queueMicrotask, document, desktop, demoMode: false,
    activeRepo: repoPath ? { repoPath } : null, state: { shiftActive: false, tasks: [] }, backgroundActive: false, startingShift: false,
    switchingRepo: false, inFlight: new Map(), localActionId: null, redactSecrets, showToast: message => warnings.push(message),
    showCredentialsSettings() { calls.push({ method: 'showCredentialsSettings' }); },
    window: { confirm(message) { confirmations.push(message); return true; }, lucide: { createIcons() {} } } };
  runInNewContext(source, context);
  const team = context.module.exports;
  const button = (label, parent = root) => {
    const found = parent.findAll(element => element.tag === 'button' && element.textContent === label)[0];
    assert.ok(found, `找不到按钮：${label}`);
    return found;
  };
  const field = (name, parent = root) => {
    const found = parent.findAll(element => element.name === name)[0];
    assert.ok(found, `找不到字段：${name}`);
    return found;
  };
  const checkbox = (label, parent = root) => {
    const found = parent.findAll(element => element.type === 'checkbox' && element.parent.textContent === label)[0];
    assert.ok(found, `找不到勾选项：${label}`);
    return found;
  };
  return { team, context, root, body, modal, taskForm, calls, warnings, confirmations, button, field, checkbox,
    stored: () => structuredClone(savedStore) };
}

function enter(control, value) { control.value = value; control.oninput?.(); }
function check(control, checked = true) { control.checked = checked; control.onchange(); }
function plain(value) { return JSON.parse(JSON.stringify(value)); }

test('角色输入仅提交 schema 字段，版本与预设归属由宿主生成，申请能力不签发授权', () => {
  const original = role({ permissions: { read: true, write: true, commands: 'npm test\n npm test \nnpm run lint', bypass: true },
    skillIds: ['skill-check', 'skill-check'], host: { admin: true } });
  const entry = builders.buildRoleEntry(original);
  assert.equal(entry.version, undefined);
  assert.equal(entry.preset, undefined);
  assert.equal(entry.host, undefined);
  assert.deepEqual(entry.permissions, { read: true, write: true, commands: ['npm test', 'npm run lint'] });
  assert.deepEqual(entry.skillIds, ['skill-check']);
  assert.equal(original.permissions.bypass, true);
  assert.deepEqual(builders.buildProjectGrant({ roleIds: [entry.id], version: 9 }), {
    roleIds: [entry.id], providers: [], accountIds: [], skillIds: [], mcpTools: [], permissions: { read: false, write: false, commands: [] },
  });
  assert.throws(() => builders.buildRoleEntry(role({ kind: 'review', permissions: { read: true, write: false, commands: [] }, mcpTools: ['local-tools:inspect'] })), /只读角色/);
  assert.throws(() => builders.buildRoleEntry(role({ permissions: { read: true }, mcpTools: ['local-tools:inspect'] })), /readOnly/);
  assert.throws(() => builders.buildRoleEntry(role({ kind: 'plan' })), /不能申请写入/);
  assert.throws(() => builders.buildRoleEntry(role({ permissions: { read: true, write: false, commands: ['npm test'] } })), /不能申请命令/);
  assert.throws(() => builders.buildRoleEntry(role({ provider: 'shell' })), /仅支持/);
});

test('协作输入只接受声明字段，保持依赖交给宿主校验，不注入权限或执行状态', () => {
  const steps = [{ stepId: 'first', roleId: 'executor', title: '步骤一', prompt: '执行已确认需求', dependsOn: ['later'] }];
  assert.equal(builders.parseTeamPlan(' '), null);
  assert.deepEqual(builders.parseTeamPlan(JSON.stringify(steps)), { steps });
  assert.deepEqual(builders.parseTeamPlan({ steps }), { steps });
  assert.notEqual(builders.parseTeamPlan({ steps }).steps[0], steps[0]);
  assert.throws(() => builders.parseTeamPlan('{'), /JSON 无效/);
  assert.throws(() => builders.parseTeamPlan({ steps, permissions: { write: true } }), /只允许 steps/);
  assert.throws(() => builders.parseTeamPlan([{ ...steps[0], roleVersion: 99 }]), /角色版本和权限由宿主/);
  assert.throws(() => builders.parseTeamPlan([{ ...steps[0], dependsOn: 'first' }]), /标识列表/);
  assert.throws(() => builders.parseTeamPlan([]), /1 至 12/);
});

test('MCP 明确定义工具与参数绑定，只允许 HTTPS 或本机 HTTP，不接受地址凭据', () => {
  const server = teamStore().servers[0];
  const entry = builders.buildServerEntry({ ...server, token: 'not-a-schema-field', tools: [{ ...server.tools[0],
    inputSchema: '{"type":"object","properties":{"path":{"type":"string"}}}', bindings: '{"path":"project-relative"}', injected: true }] });
  assert.equal(entry.version, undefined);
  assert.equal(entry.token, undefined);
  assert.equal(entry.tools[0].injected, undefined);
  assert.deepEqual(entry.tools[0].bindings, { path: 'project-relative' });
  assert.equal(entry.tools[0].readOnly, true);
  assert.throws(() => builders.buildServerEntry({ ...server, url: 'http://192.168.0.5/mcp' }), /仅支持 HTTPS/);
  assert.throws(() => builders.buildServerEntry({ ...server, url: 'https://user:password@example.com/mcp' }), /不能包含账号密码/);
  assert.throws(() => builders.buildServerEntry({ ...server, url: 'https://example.com/mcp?api_key=secret-value' }), /凭据查询参数/);
  assert.throws(() => builders.buildServerEntry({ ...server, tools: [{ ...server.tools[0], bindings: '[]' }] }), /JSON 对象/);
  assert.throws(() => builders.buildServerEntry({ ...server, tools: [...server.tools, ...server.tools] }), /工具名称重复/);
});

test('未选项目仍可复制预设并保存个人新版本，编辑跨 render 保留且不自动授权', async () => {
  const view = fixture(teamStore(), '');
  await view.team.initialize();
  assert.equal(view.button('当前项目授权').disabled, true);
  assert.equal(view.field('instructions').disabled, true);
  view.button('复制为个人角色').onclick();
  assert.equal(view.field('instructions').disabled, false);
  const name = view.field('name');
  enter(name, '<img src=x onerror=alert(1)>');
  enter(view.field('instructions'), '新的提示词');
  view.team.render();
  assert.equal(view.field('name'), name);
  await view.root.querySelector('form').submit();
  const saved = view.calls.find(call => call.method === 'saveTeamEntry');
  assert.equal(saved.revision, 7);
  assert.equal(saved.kind, 'roles');
  assert.match(saved.input.id, /^custom-[\da-f-]{36}$/);
  assert.equal(saved.input.name, '<img src=x onerror=alert(1)>');
  assert.equal(saved.input.instructions, '新的提示词');
  assert.equal(saved.input.version, undefined);
  assert.equal(saved.input.preset, undefined);
  assert.deepEqual(view.stored().projects, {});
  assert.equal(view.stored().roles.find(entry => entry.id === 'executor').instructions, '限定范围完成实现。');
  await view.button('停用角色').onclick();
  const disabled = view.calls.filter(call => call.method === 'saveTeamEntry').at(-1);
  assert.equal(disabled.input.id, saved.input.id);
  assert.equal(disabled.input.enabled, false);
  assert.equal(view.stored().roles.length, 2);
  assert.equal(view.stored().roles.find(entry => entry.id === saved.input.id).enabled, false);
});

test('项目授权逐项勾选，独立保存且不带版本；切仓后旧窗口不能写入', async () => {
  const view = fixture();
  await view.team.initialize();
  view.team.showProjectAccess();
  let dialog = view.body.querySelector('dialog');
  assert.ok(dialog.findAll(element => element.type === 'checkbox').every(control => !control.checked));
  check(view.checkbox('执行工程师 · v3', dialog));
  await dialog.querySelector('form').submit();
  const saved = view.calls.find(call => call.method === 'saveTeamGrant');
  assert.equal(saved.project, '/project/one');
  assert.equal(saved.revision, 7);
  assert.deepEqual(saved.grant, { roleIds: ['executor'], providers: [], accountIds: [], skillIds: [], mcpTools: [],
    permissions: { read: false, write: false, commands: [] } });
  view.team.showProjectAccess();
  dialog = view.body.querySelector('dialog');
  check(view.checkbox('Codex CLI', dialog));
  view.context.activeRepo.repoPath = '/project/two';
  await dialog.querySelector('form').submit();
  assert.equal(view.calls.filter(call => call.method === 'saveTeamGrant').length, 1);
  assert.match(dialog.textContent, /项目已切换/);
  dialog.close();
  view.team.showProjectAccess();
  assert.ok(view.body.querySelector('dialog').findAll(element => element.type === 'checkbox').every(control => !control.checked));
});

test('Skills 正文和 MCP 工具通过可操作编辑器保存，固定参数必须显式填写且不自动授予项目', async () => {
  const view = fixture();
  await view.team.initialize();
  view.button('Skills').onclick();
  view.button('新建 Skill').onclick();
  enter(view.field('name'), '交付核对');
  enter(view.field('body'), '只注入正文，不自动执行 attached-script.sh。');
  await view.root.querySelector('form').submit();
  let saved = view.calls.filter(call => call.method === 'saveTeamEntry').at(-1);
  assert.equal(saved.kind, 'skills');
  assert.match(saved.input.body, /attached-script.sh/);
  assert.deepEqual(Object.keys(saved.input), ['id', 'name', 'body', 'enabled']);
  view.button('MCP 连接').onclick();
  view.button('登记 MCP 连接').onclick();
  enter(view.field('name'), '项目内检查');
  enter(view.field('url'), 'http://localhost:4512/mcp');
  view.button('添加工具定义').onclick();
  enter(view.field('toolName-0'), 'inspect_project');
  enter(view.field('toolDescription-0'), '核对指定项目');
  enter(view.field('toolSchema-0'), '{"type":"object","properties":{"project":{"type":"string"}},"additionalProperties":false}');
  enter(view.field('toolBindings-0'), '{"project":"/project/one"}');
  check(view.checkbox('服务器声明只读（仅供参考，不构成授权）'));
  await view.root.querySelector('form').submit();
  saved = view.calls.filter(call => call.method === 'saveTeamEntry').at(-1);
  assert.equal(saved.kind, 'servers');
  assert.deepEqual(saved.input.tools[0].bindings, { project: '/project/one' });
  assert.equal(saved.input.tools[0].readOnly, true);
  assert.equal(saved.input.version, undefined);
  assert.deepEqual(view.stored().projects, {});
  assert.equal(view.calls.filter(call => call.method.startsWith('inspect')).length, 0);
});

test('保存期间旧目录按钮不能切换编辑器；宿主取消或保存失败提示不会被刷新覆盖', async () => {
  const view = fixture(teamStore({ roles: [role({ preset: false })] }));
  await view.team.initialize();
  enter(view.field('instructions'), '正在保存的新提示词');
  let completeSave;
  view.context.desktop.saveTeamEntry = () => new Promise(resolve => { completeSave = resolve; });
  const pending = view.root.querySelector('form').submit();
  view.button('Skills').onclick();
  assert.equal(view.field('instructions').value, '正在保存的新提示词');
  completeSave(teamStore({ revision: 8, roles: [role({ preset: false, version: 4, instructions: '正在保存的新提示词' })] }));
  await pending;
  assert.equal(view.field('instructions').value, '正在保存的新提示词');
  view.team.showProjectAccess();
  const dialog = view.body.querySelector('dialog');
  let attempts = 0;
  view.context.desktop.saveTeamGrant = async () => {
    attempts++;
    if (attempts === 1) return { canceled: true };
    throw new Error('revision conflict; api_key=grant-secret');
  };
  await dialog.querySelector('form').submit();
  view.team.render();
  assert.match(dialog.textContent, /已取消原生确认/);
  await dialog.querySelector('form').submit();
  view.team.render();
  assert.match(dialog.textContent, /revision conflict/);
  assert.doesNotMatch(dialog.textContent, /grant-secret/);
  assert.equal(attempts, 2);
});

test('执行、后台、启动、切仓、在途与验收锁均禁止旧处理器保存，授权仍能只读查看', async () => {
  const view = fixture(teamStore({ roles: [role({ preset: false })] }));
  await view.team.initialize();
  const originalForm = view.root.querySelector('form');
  const lockCases = [
    () => { view.context.state.shiftActive = true; }, () => { view.context.backgroundActive = true; },
    () => { view.context.startingShift = true; }, () => { view.context.switchingRepo = true; },
    () => { view.context.inFlight.set('run', {}); }, () => { view.context.localActionId = 'approval'; },
  ];
  for (const lock of lockCases) {
    lock();
    view.team.render();
    assert.equal(view.button('保存新版本').disabled, true);
    await originalForm.submit();
    assert.equal(view.calls.filter(call => call.method === 'saveTeamEntry').length, 0);
    view.team.showProjectAccess();
    const dialog = view.body.querySelector('dialog');
    assert.equal(view.button('保存此项目授权', dialog).disabled, true);
    await dialog.querySelector('form').submit();
    assert.equal(view.calls.filter(call => call.method === 'saveTeamGrant').length, 0);
    dialog.close();
    Object.assign(view.context, { backgroundActive: false, startingShift: false, switchingRepo: false, localActionId: null });
    view.context.state.shiftActive = false;
    view.context.inFlight.clear();
  }
});

test('任务表单仅在自己的可见提交作用域生效，角色默认模型先于路由，其他来源与显式模型保持不变', async () => {
  const grant = builders.buildProjectGrant({ roleIds: ['executor'], providers: ['claude'], accountIds: ['claude-cli'] });
  const view = fixture(teamStore({ projects: { '/project/one': grant } }));
  await view.team.initialize();
  view.team.bindTaskFields();
  view.team.bindTaskFields();
  assert.equal(view.taskForm.findAll(element => element.id === 'aiTeamTaskFields').length, 1);
  assert.equal(view.field('teamPlan', view.taskForm).value, '');
  const selector = view.field('roleId', view.taskForm);
  selector.value = 'executor';
  selector.onchange();
  assert.equal(view.taskForm.elements.provider.value, 'claude');
  selector.value = '';
  selector.onchange();
  assert.equal(view.taskForm.elements.provider.value, 'codex');
  selector.value = 'executor';
  selector.onchange();
  view.modal.classList.remove('hidden');
  const unrelated = { title: '对话来源', provider: 'codex', model: 'conversation-model' };
  assert.equal(view.team.applyTask(unrelated), unrelated);
  assert.equal(view.team.resolveSelection(unrelated), unrelated);
  const submitted = [];
  view.taskForm.addEventListener('submit', () => {
    const selection = view.team.resolveSelection({ title: '表单任务', provider: view.taskForm.elements.provider.value, model: '' });
    submitted.push(view.team.applyTask({ ...selection, model: selection.model || 'project-route-model' }, selection));
  });
  await view.taskForm.submit();
  assert.equal(submitted[0].roleId, 'executor');
  assert.equal(submitted[0].roleVersion, 3);
  assert.equal(submitted[0].model, 'role-model');
  assert.equal(view.team.applyTask(unrelated), unrelated);
  assert.equal(view.team.resolveSelection({ roleId: 'executor', provider: 'claude', model: 'task-explicit-model' }).model, 'task-explicit-model');
  assert.equal(view.team.resolveSelection({ roleId: 'executor', provider: 'codex', model: '' }).model, '');
  assert.throws(() => view.team.resolveSelection({ roleId: 'executor', roleVersion: 2 }), /版本已变化/);
  view.context.activeRepo.repoPath = '/project/two';
  view.context.document.listeners['nightshift:project-changed'][0]();
  assert.equal(selector.value, '');
  assert.equal(view.field('teamPlan', view.taskForm).value, '');
});

test('无效协作计划在表单捕获阶段阻止入队；示例仅编辑草稿，宿主最终展开', async () => {
  const view = fixture();
  await view.team.initialize();
  view.team.bindTaskFields();
  view.modal.classList.remove('hidden');
  let queued = 0;
  view.taskForm.addEventListener('submit', () => queued++);
  const plan = view.field('teamPlan', view.taskForm);
  enter(plan, '{');
  const event = await view.taskForm.submit();
  assert.equal(event.stopped, true);
  assert.equal(queued, 0);
  assert.match(view.warnings.at(-1), /JSON 无效/);
  enter(plan, '');
  view.button('填入并行 JSON 示例', view.taskForm).onclick();
  assert.equal(queued, 0);
  assert.equal(view.calls.filter(call => call.method !== 'loadTeam').length, 0);
  const parsed = view.team.parseTeamPlan(plan.value);
  assert.equal(parsed.steps.length, 2);
  assert.ok(parsed.steps.every(step => step.dependsOn.length === 0));
  assert.deepEqual(plain(Object.keys(parsed.steps[0])), ['stepId', 'roleId', 'title', 'prompt', 'dependsOn']);
});

test('连接检查只由明确点击发起，账号复用安全入口，MCP 测试不自动授权', async () => {
  const view = fixture();
  await view.team.initialize();
  assert.deepEqual(view.calls.map(call => call.method), ['loadTeam']);
  view.button('账号状态').onclick();
  assert.equal(view.root.querySelectorAll('input').length, 0);
  view.button('打开既有安全凭据设置').onclick();
  await view.button('检查登录与安全账号状态').onclick();
  assert.equal(view.calls.at(-1).method, 'inspectTeamConnection');
  assert.equal(view.calls.at(-1).provider, 'codex');
  view.button('MCP 连接').onclick();
  await view.button('测试已保存的连接').onclick();
  assert.equal(view.calls.at(-1).method, 'inspectTeamServer');
  assert.equal(view.calls.at(-1).identifier, 'local-tools');
  assert.deepEqual(view.stored().projects, {});
  assert.equal(view.calls.some(call => /saveTeam/.test(call.method)), false);
});

test('保存冲突或异常脱敏并保留草稿，不自动重试；读取失败不可覆盖目录', async () => {
  const view = fixture(teamStore({ roles: [role({ preset: false })] }));
  await view.team.initialize();
  enter(view.field('instructions'), '尚未保存的内容');
  let attempts = 0;
  view.context.desktop.saveTeamEntry = async () => { attempts++; throw new Error('revision conflict; api_key=super-secret-value'); };
  await view.root.querySelector('form').submit();
  assert.equal(attempts, 1);
  assert.equal(view.field('instructions').value, '尚未保存的内容');
  assert.match(view.root.textContent, /revision conflict/);
  assert.doesNotMatch(view.root.textContent + view.warnings.join(''), /super-secret-value/);
  const failed = fixture();
  failed.context.desktop.loadTeam = async () => { throw new Error('Authorization: Bearer confidential-value'); };
  await failed.team.initialize();
  assert.equal(failed.button('新建角色').disabled, true);
  assert.doesNotMatch(failed.root.textContent + failed.warnings.join(''), /confidential-value/);
});

test('运行证据仅呈现宿主快照与交接引用，不从当前角色推算历史权限，不渲染 HTML 或产物正文', () => {
  const view = fixture();
  const container = new FakeElement('div');
  const legacy = { roleId: 'executor' };
  assert.equal(view.team.renderTaskEvidence(legacy, container), null);
  const task = { roleSnapshot: { roleId: 'executor', roleVersion: 1, provider: 'codex', model: 'frozen-model',
    effectivePermissions: { read: true, write: false, commands: [] }, skillIds: ['skill-v1'], mcpTools: [] },
    collaborationId: 'collab-old', handoffs: [{ id: 'handoff-once', sourceStepId: 'plan', targetStepId: 'implement', status: 'saved',
      sourceRunId: 'run-previous', reason: 'api_key=secret-in-error', artifactRefs: [{ id: '<img src=x>', body: 'PRIVATE ARTIFACT BODY' }] }] };
  view.team.renderTaskEvidence(task, container);
  view.team.renderTaskEvidence(task, container);
  assert.equal(container.children.length, 1);
  assert.match(container.textContent, /v1.*codex.*frozen-model/);
  assert.match(container.textContent, /读取 允许 \/ 写入 不允许 \/ 命令 0 项/);
  assert.match(container.textContent, /collab-old.*plan → implement.*handoff-once.*<img src=x>/);
  assert.doesNotMatch(container.textContent, /role-model|secret-in-error|PRIVATE ARTIFACT BODY/);
  assert.equal(container.querySelectorAll('button').length, 0);
  assert.equal(container.querySelectorAll('img').length, 0);
  assert.deepEqual(task.roleSnapshot.effectivePermissions, { read: true, write: false, commands: [] });
  view.team.renderTaskEvidence({ roleSnapshot: { role: role(), provider: 'codex', model: 'host-model',
    permissions: { read: true, write: false, commands: [] }, account: { id: 'codex-stored' }, grantVersion: 6,
    skills: [{ id: 'frozen-skill', name: '历史能力', version: 5 }], servers: teamStore().servers } }, container);
  assert.match(container.textContent, /执行工程师.*v3.*codex.*host-model.*codex-stored.*项目授权 v6/);
  assert.match(container.textContent, /frozen-skill.*v5/);
  assert.match(container.textContent, /local-tools:inspect.*v1/);
  assert.match(container.textContent, /写入 不允许/);
});
