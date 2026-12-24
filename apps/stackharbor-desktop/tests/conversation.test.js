'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const vm = require('node:vm');
const { askConversation } = require('../src/conversation');

const options = { project: 'demo', messages: [{ role: 'user', content: '需求' }] };

test('无效工具、角色或超长记录在授权前拒绝，取消不启动 CLI', async () => {
  for (const invalid of [{ provider: 'other' }, { provider: null }, { messages: [{ role: 'system', content: 'x' }] },
    { messages: [{ role: 'user', content: 'x'.repeat(100001) }] }]) {
    await assert.rejects(askConversation({ ...options, ...invalid }, assert.fail, assert.fail), /工具|对话/);
  }
  assert.equal(await askConversation({ ...options, confirmed: true }, confirmation => {
    assert.equal(confirmation.defaultId, 0);
    assert.match(confirmation.message, /Codex CLI/);
    assert.match(confirmation.detail, /模型：CLI 默认模型/);
    assert.match(confirmation.detail, /项目名「demo」及本对话全部 1 条消息/);
    assert.match(confirmation.detail, /敏感信息/);
    assert.match(confirmation.detail, /不读取仓库、不执行任务/);
    assert.doesNotMatch(confirmation.detail, /费用|计费|预算|上限/);
    return false;
  }, assert.fail), null);
});

test('默认 Codex 不受旧预算字段限制，隔离工具与 MCP，仅从标准输入发送对话', async () => {
  const messages = [...options.messages, { role: 'assistant', content: '范围？' }, { role: 'user', content: '仅首页' }];
  const commands = [];
  let directory;
  const reply = await askConversation({ ...options, messages, budgetUsd: 10 }, () => true, (command, args, config, callback) => {
    directory = config.cwd;
    commands.push(args);
    assert.equal(command, 'codex');
    assert.ok(!args.join(' ').includes('仅首页'));
    return { stdin: { on() {}, end(input) {
      if (args[0] === 'mcp') {
        assert.deepEqual(args, ['mcp', 'list', '--json']);
        assert.equal(input, undefined);
        return callback(null, JSON.stringify([{ name: 'fixture', enabled: true, transport: { env: { SECRET: 'not-for-prompt' } } }]));
      }
      assert.deepEqual(JSON.parse(input), { project: 'demo', messages });
      assert.equal(args[args.indexOf('-s') + 1], 'read-only');
      assert.equal(args[args.indexOf('-a') + 1], 'never');
      assert.ok(args.includes('mcp_servers={"fixture"={command="/usr/bin/false",enabled=false}}'));
      for (const feature of ['shell_tool', 'unified_exec', 'apps', 'hooks', 'plugins', 'browser_use', 'computer_use']) {
        assert.ok(args.some(argument => argument.includes(`${feature}=false`)), feature);
      }
      assert.ok(args.includes('web_search="disabled"'));
      assert.ok(args.includes('--ephemeral'));
      assert.ok(args.includes('--skip-git-repo-check'));
      assert.ok(!args.includes('--max-budget-usd'));
      assert.ok(!args.join(' ').includes('not-for-prompt'));
      callback(null, [
        { type: 'thread.started', thread_id: 'fixture-thread' },
        { type: 'item.completed', item: { type: 'reasoning', text: '不显示推理' } },
        { type: 'item.completed', item: { type: 'agent_message', text: '确认范围' } },
        { type: 'turn.completed', usage: {} },
      ].map(event => JSON.stringify(event)).join('\n'));
    } } };
  });
  assert.equal(reply, '确认范围');
  assert.equal(commands.length, 2);
  assert.equal(existsSync(directory), false);
});

test('仍可选择 Claude，不设置对话预算，仅通过标准输入传递消息并禁用工具', async () => {
  const messages = [...options.messages, { role: 'assistant', content: '范围？' }, { role: 'user', content: '仅首页' }];
  let directory;
  const reply = await askConversation({ ...options, provider: 'claude', messages }, confirmation => {
    assert.match(confirmation.message, /Claude Code/);
    return true;
  }, (command, args, config, callback) => {
    directory = config.cwd;
    assert.equal(command, 'claude');
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.ok(!args.includes('--max-budget-usd'));
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
    assert.ok(!args.join(' ').includes('仅首页'));
    return { stdin: { on() {}, end(input) {
      assert.deepEqual(JSON.parse(input), { project: 'demo', messages });
      callback(null, JSON.stringify({ subtype: 'success', result: '确认范围' }));
    } } };
  });
  assert.equal(reply, '确认范围');
  assert.equal(existsSync(directory), false);
});

test('Codex 配置或输出无效时不放行，错误不回显原始内容，始终清理临时目录', async () => {
  for (const failure of ['mcp', 'json', 'unfinished', 'failed', 'empty', 'missing']) {
    let directory;
    let dispatched = false;
    await assert.rejects(askConversation(options, () => true, (_command, args, config, callback) => {
      directory = config.cwd;
      return { stdin: { on() {}, end() {
        if (failure === 'missing') return callback(Object.assign(new Error('private-output'), { code: 'ENOENT' }));
        if (args[0] === 'mcp') return callback(null, failure === 'mcp' ? '{}' : '[]');
        dispatched = true;
        const events = [{ type: 'item.completed', item: { type: 'agent_message', text: failure === 'empty' ? '' : 'private-output' } }];
        if (failure !== 'unfinished') events.push({ type: 'turn.completed' });
        if (failure === 'failed') events.push({ type: 'turn.failed', error: { message: 'private-output' } });
        callback(null, failure === 'json' ? 'private-output' : events.map(event => JSON.stringify(event)).join('\n'));
      } } };
    }), error => {
      assert.match(error.message, /Codex/);
      assert.doesNotMatch(error.message, /private-output/);
      return true;
    });
    assert.equal(existsSync(directory), false);
    if (failure === 'mcp' || failure === 'missing') assert.equal(dispatched, false);
  }
});

test('对话保留多轮上下文，转单须确认，不自动执行，可打开关联交付', async () => {
  const forms = {};
  const root = { querySelector: selector => forms[selector] ??= {} };
  const data = { conversations: [], requirements: [] };
  const state = { tasks: [] };
  const requests = [];
  const context = vm.createContext({ document: { getElementById: () => root, addEventListener() {} }, state,
    getAiDefaults: provider => ({ provider: provider || 'codex', model: provider === 'claude' ? 'sonnet' : 'gpt-6.1-sol' }),
    activeRepo: { name: 'demo', repoPath: '/demo' }, switchingRepo: false, startingShift: false,
    backgroundActive: false, loadFailed: false, lastSaveFailed: false, getWorkbenchData: () => data,
    crypto: { randomUUID: () => 'thread' }, escapeHtml: String, persistState: async () => true,
    desktop: { askConversation: async request => { requests.push(request); return '建议'; } },
    createLocalTask: task => ({ ...task, status: 'queued' }), allocateTaskId: () => 'T-01',
    showToast() {}, renderAll: () => context.renderConversations(), statusMeta: {}, triageStatuses: ['approved'],
    switchTab: tab => { state.activeTab = tab; }, createRequirementDraft: (text, conversationId) => data.requirements.push({ text, conversationId }),
  });
  vm.runInContext(readFileSync(require.resolve('../src/renderer/conversation-view'), 'utf8'), context);
  vm.runInContext(readFileSync(require.resolve('../src/renderer/conversations'), 'utf8'), context);
  context.renderConversations();
  assert.match(root.innerHTML, /value="codex" selected/);
  assert.match(root.innerHTML, /class="chatRail"/);
  assert.match(root.innerHTML, /class="chatMain"/);
  assert.match(root.innerHTML, /class="harborBot"/);
  assert.match(root.innerHTML, /class="chatMenu" data-chat-menu/);
  assert.match(root.innerHTML, /class="contextSheet conversation-context-rail"/);
  assert.doesNotMatch(root.innerHTML, /Agent 配置|下一步|conversation-back-button/);
  assert.doesNotMatch(root.innerHTML, /conversation-composer-controls/);
  assert.doesNotMatch(root.innerHTML, /name="budgetUsd"|本轮预算/);
  const event = { preventDefault() {} };
  const click = dataset => root.onclick({ target: { closest: () => ({ dataset }) } });
  for (const value of ['目标', '补充']) {
    const chat = forms['[data-chat]'];
    chat.elements = { content: { value }, provider: { value: value === '目标' ? 'codex' : 'claude' }, model: { value: 'gpt-6.1-sol' } };
    chat.oninput();
    await chat.onsubmit(event);
  }
  assert.equal(requests[0].provider, 'codex');
  assert.equal(requests[0].model, 'gpt-6.1-sol');
  assert.ok(!Object.hasOwn(requests[0], 'budgetUsd'));
  assert.equal(requests[1].provider, 'claude');
  assert.equal(requests[1].model, 'sonnet');
  assert.equal(requests[1].messages.length, 3);
  assert.equal(data.conversations[0].messages.length, 4);
  assert.match(root.innerHTML, /chat-workflow-actions/);
  assert.equal(data.conversations[0].messages[1].provider, 'codex');
  assert.equal(data.conversations[0].messages[3].provider, 'claude');
  assert.match(root.innerHTML, /Codex/);
  assert.match(root.innerHTML, /value="claude" selected/);
  forms['[data-chat]'].elements.content.focus = () => {};
  await click({ action: 'scope' });
  assert.match(root.innerHTML, /范围：\n不做事项：\n验收标准：/);
  assert.equal(requests.length, 2);
  await click({ action: 'task' });
  assert.equal(state.tasks.length, 0);
  await forms['[data-task]'].onsubmit(event);
  assert.equal(state.tasks[0].conversationId, 'thread');
  assert.equal(state.tasks[0].provider, 'codex');
  assert.equal(state.tasks[0].model, 'gpt-6.1-sol');
  assert.match(state.tasks[0].prompt, /目标[\s\S]*补充/);
  assert.match(state.tasks[0].prompt, /Codex：建议[\s\S]*Claude：建议/);
  assert.equal(state.tasks[0].status, 'queued');
  await click({ action: 'requirement' });
  assert.equal(data.requirements[0].conversationId, 'thread');
  assert.match(data.requirements[0].text, /补充/);
  state.tasks[0].status = 'approved';
  await click({ progress: 'T-01' });
  assert.equal(state.selectedTriageId, 'T-01');
  assert.equal(state.activeTab, 'triage');
});

test('整队列确认包含冷却任务与仓库限制，混排或安排变化时不触发启动入口', async () => {
  let starts = 0;
  const root = { querySelector: () => ({}) };
  const state = { totalBudget: 10, maxConcurrency: 2, protectedPaths: ['.env*'], stopTime: '07:30', verifyCmd: 'npm test', tasks: [
    { id: 'A', title: '首页', conversationId: 'thread', status: 'queued', provider: 'claude', budget: 2 },
    { id: 'B', title: '重试', requirementId: 'R', status: 'cooling_down', provider: 'codex' },
  ] };
  const data = { conversations: [{ id: 'thread', title: '目标', messages: [] }], requirements: [{ id: 'R', conversationId: 'thread' }] };
  const context = vm.createContext({ state, activeRepo: { name: 'demo', repoPath: '/demo' }, desktop: { askConversation: assert.fail },
    demoMode: false, activeSchedule: null,
    document: { getElementById: id => id === 'toggleShiftBtn' ? { click() { starts++; } } : root, addEventListener() {} },
    getAiDefaults: provider => ({ provider: provider || 'codex', model: '' }),
    getWorkbenchData: () => data, switchingRepo: false, startingShift: false, backgroundActive: false, loadFailed: false,
    lastSaveFailed: false, escapeHtml: String, statusMeta: {}, triageStatuses: [], showToast() {}, switchTab(tab) { state.activeTab = tab; } });
  vm.runInContext(readFileSync(require.resolve('../src/renderer/conversation-view'), 'utf8'), context);
  vm.runInContext(readFileSync(require.resolve('../src/renderer/conversations'), 'utf8'), context);
  vm.runInContext(readFileSync(require.resolve('../src/renderer/task-execution'), 'utf8'), context);
  const click = action => root.onclick({ target: { closest: () => ({ dataset: { action } }) } });
  context.renderConversations();
  for (const label of ['/demo', '整队列共 2 项', '并发上限 2', '.env*', '07:30', 'npm test', 'A · 首页', 'B · 重试']) assert.ok(root.innerHTML.includes(label));
  assert.doesNotMatch(root.innerHTML, /预算|次数上限|分钟上限/);
  state.maxConcurrency = 1;
  await click('start');
  assert.equal(starts, 0);
  await click('start');
  assert.equal(starts, 1);
  assert.deepEqual([...context.getTaskExecutionDraft().selection], ['A', 'B']);
  state.tasks.push({ id: 'C', title: '外部', status: 'cooling_down', provider: 'codex' });
  await click('start');
  assert.match(root.innerHTML, /其他来源 · C · 外部/);
  assert.doesNotMatch(root.innerHTML, /data-action="start"/);
  await click('start');
  assert.equal(starts, 1);
  await click('queue');
  assert.equal(state.activeTab, 'queue');
});

function createConversationFixture({ conversations = [], requirements = [], tasks = [], reply = async () => '真实接口的模拟回复', persist = async () => true } = {}) {
  const contentField = { value: '', focus() {}, setSelectionRange() {} };
  const forms = {
    '[data-chat]': { elements: { content: contentField } },
    '[data-history]': { scrollTop: 0, scrollHeight: 100, clientHeight: 100 },
  };
  const root = { querySelector: selector => forms[selector] ??= { dataset: {} } };
  const data = { conversations, requirements };
  const state = { tasks };
  const requests = [];
  const saves = [];
  const toasts = [];
  const dialogs = [];
  const requirementDrafts = [];
  let nextThreadId = 1;
  const htmlEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const context = vm.createContext({
    document: { getElementById: () => root, addEventListener() {} },
    state,
    activeRepo: { name: 'demo', repoPath: '/demo' },
    switchingRepo: false,
    startingShift: false,
    backgroundActive: false,
    loadFailed: false,
    lastSaveFailed: false,
    getWorkbenchData: () => data,
    getAiDefaults: provider => ({ provider: provider || 'codex', model: provider === 'claude' ? 'sonnet' : 'gpt-6.1-sol' }),
    crypto: { randomUUID: () => `branch-${nextThreadId++}` },
    structuredClone,
    escapeHtml: value => String(value).replace(/[&<>"']/g, character => htmlEntities[character]),
    desktop: { askConversation: async request => { requests.push(request); return reply(request); } },
    persistState: async () => { saves.push(structuredClone(data)); return persist(); },
    createLocalTask: task => ({ ...task, status: 'queued' }),
    allocateTaskId: () => `T-${state.tasks.length + 1}`,
    showToast: (message, tone) => toasts.push({ message, tone }),
    renderAll: () => context.renderConversations(),
    statusMeta: { queued: { label: '排队中' } },
    triageStatuses: ['approved'],
    switchTab: tab => { state.activeTab = tab; },
    createRequirementDraft: (text, conversationId, metadata) => {
      const requirement = { id: `R-${requirementDrafts.length + 1}`, title: '整理的需求', text, conversationId, ...metadata };
      requirementDrafts.push(requirement);
      data.requirements.push(requirement);
    },
    createHarborDialog: title => {
      const form = { elements: { title: { value: '', select() {} }, model: { value: '', focus() {} } } };
      const content = { querySelector: () => form };
      const dialog = { close() { dialog.closed = true; } };
      dialogs.push({ title, form, content, dialog });
      return { content, dialog };
    },
  });
  vm.runInContext(readFileSync(require.resolve('../src/renderer/conversation-view'), 'utf8'), context);
  vm.runInContext(readFileSync(require.resolve('../src/renderer/conversations'), 'utf8'), context);
  context.renderConversations();
  return {
    context, root, forms, data, state, requests, saves, toasts, dialogs, requirementDrafts,
    getSession: () => context.renderConversations.sessions.get('/demo'),
    click: dataset => root.onclick({ target: { closest: () => ({ dataset }) } }),
    writeDraft: content => { contentField.value = content; forms['[data-chat]'].oninput(); },
    submit: () => forms['[data-chat]'].onsubmit({ preventDefault() {} }),
  };
}

function createConversationThread() {
  return { id: 'thread', title: '原会话', messages: [
    { role: 'user', content: '第一轮目标' },
    { role: 'assistant', content: '第一轮方案', provider: 'codex', model: 'gpt-6.1-sol' },
    { role: 'user', content: '第二轮补充' },
    { role: 'assistant', content: '第二轮方案', provider: 'claude', model: 'sonnet' },
  ] };
}

test('富文本和引用先安全转义，脚本及代码不会成为可执行 HTML', () => {
  const { context } = createConversationFixture();
  const html = context.renderConversationRichText('<script>alert("x")</script>\n\n**方案** 和 `<img src=x onerror=alert(1)>`\n\n```html\n<script>danger()</script>\n```');
  assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.match(html, /<strong>方案<\/strong>/);
  assert.match(html, /<code>&lt;img src=x onerror=alert\(1\)&gt;<\/code>/);
  assert.match(html, /<pre class="codeBlock">&lt;script&gt;danger\(\)&lt;\/script&gt;<\/pre>/);
  assert.doesNotMatch(html, /<script\b|<img\b/);
  const token = context.renderConversationReferenceToken({ type: 'task', id: 'T-" onclick="danger()', title: '<img src=x>' }, true);
  assert.match(token, /data-reference-id="T-&quot; onclick=&quot;danger\(\)"/);
  assert.match(token, /&lt;img src=x&gt;/);
  assert.match(token, /data-action="remove-reference"/);
  assert.doesNotMatch(token, /<img\b|\s(?:onclick|onerror)="/);
});

test('每轮关联计划和任务只显示在对应回复，旧记录仅归入最后一轮', () => {
  const { context } = createConversationFixture();
  const html = context.renderConversationTurns({ messages: createConversationThread().messages, locked: false,
    requirements: [
      { id: 'R-FIRST', title: 'FIRST-REQUIREMENT', conversationMessageIndex: 1, versions: [{ plan: [{ title: 'FIRST-PLAN' }] }] },
      { id: 'R-SECOND', title: 'SECOND-REQUIREMENT', conversationMessageIndex: 3, versions: [{ plan: [{ title: 'SECOND-PLAN' }], taskIds: ['T-PLANNED'] }] },
      { id: 'R-LEGACY', title: 'LEGACY-REQUIREMENT' },
    ], tasks: [
      { id: 'T-FIRST', title: 'FIRST-TASK', status: 'queued', conversationMessageIndex: 1 },
      { id: 'T-SECOND', title: 'SECOND-TASK', status: 'queued', conversationMessageIndex: 3 },
      { id: 'T-LEGACY', title: 'LEGACY-TASK', status: 'queued' },
      { id: 'T-PLANNED', title: 'PLANNED-TASK-NOT-DUPLICATED', status: 'queued', requirementId: 'R-SECOND', conversationMessageIndex: 3 },
    ] });
  const assistantTurns = [...html.matchAll(/<article class="botTurn[\s\S]*?<\/article>/g)].map(match => match[0]);
  assert.equal(assistantTurns.length, 2);
  assert.match(assistantTurns[0], /FIRST-REQUIREMENT/);
  assert.match(assistantTurns[0], /FIRST-PLAN/);
  assert.match(assistantTurns[0], /FIRST-TASK/);
  assert.match(assistantTurns[0], /待确认/);
  assert.doesNotMatch(assistantTurns[0], /SECOND-|LEGACY-/);
  assert.match(assistantTurns[1], /SECOND-REQUIREMENT/);
  assert.match(assistantTurns[1], /SECOND-PLAN/);
  assert.match(assistantTurns[1], /SECOND-TASK/);
  assert.match(assistantTurns[1], /LEGACY-REQUIREMENT/);
  assert.match(assistantTurns[1], /LEGACY-TASK/);
  assert.match(assistantTurns[1], /已入队/);
  assert.doesNotMatch(assistantTurns[1], /FIRST-|PLANNED-TASK-NOT-DUPLICATED/);
});

test('逐轮转任务必须确认且不启动，仅收录本轮并保留需求轮次元数据', async () => {
  const thread = createConversationThread();
  const fixture = createConversationFixture({ conversations: [thread], reply: assert.fail });
  await fixture.click({ action: 'task', messageIndex: '0' });
  assert.equal(fixture.getSession().drafts.get('thread').task, undefined);
  await fixture.click({ action: 'task', messageIndex: '1' });
  assert.equal(fixture.state.tasks.length, 0);
  assert.equal(fixture.saves.length, 0);
  assert.match(fixture.root.innerHTML, /确认入队，不启动/);
  const confirmation = fixture.getSession().drafts.get('thread').task;
  assert.equal(confirmation.title, '第一轮目标');
  assert.match(confirmation.prompt, /我：第一轮目标\n\nCodex：第一轮方案/);
  assert.doesNotMatch(confirmation.prompt, /第二轮/);
  await fixture.forms['[data-task]'].onsubmit({ preventDefault() {} });
  assert.equal(fixture.state.tasks.length, 1);
  assert.equal(fixture.state.tasks[0].conversationId, 'thread');
  assert.equal(fixture.state.tasks[0].conversationMessageIndex, 1);
  assert.equal(fixture.state.tasks[0].status, 'queued');
  assert.doesNotMatch(fixture.state.tasks[0].prompt, /第二轮/);
  await fixture.click({ action: 'requirement', messageIndex: '3' });
  assert.equal(fixture.requirementDrafts.length, 1);
  assert.equal(fixture.requirementDrafts[0].conversationId, 'thread');
  assert.equal(fixture.requirementDrafts[0].conversationMessageIndex, 3);
  assert.match(fixture.requirementDrafts[0].text, /我：第二轮补充\n\nClaude：第二轮方案/);
  assert.doesNotMatch(fixture.requirementDrafts[0].text, /第一轮/);
  assert.equal(fixture.state.activeTab, 'requirements');
  assert.equal(fixture.requests.length, 0);
});

test('引用菜单搜索并发送主动选择的快照，不发送未选择的项目内容', async () => {
  const requirement = { id: 'R-1', title: '首页范围', versions: [{ original: '仅调整首页', acceptanceCriteria: ['通过可访问性检查'] }] };
  const fixture = createConversationFixture({ requirements: [requirement],
    tasks: [{ id: 'T-PRIVATE', title: '无关任务', prompt: 'UNSELECTED-PRIVATE-CONTENT', status: 'queued' }] });
  await fixture.click({ action: 'references' });
  assert.equal(fixture.forms['[data-chat-menu]'].hidden, false);
  const search = fixture.forms['[data-reference-query]'];
  search.value = '首页';
  search.oninput();
  assert.match(fixture.forms['[data-reference-list]'].innerHTML, /R-1/);
  assert.doesNotMatch(fixture.forms['[data-reference-list]'].innerHTML, /T-PRIVATE/);
  await fixture.click({ action: 'add-reference', referenceType: 'requirement', referenceId: 'R-1' });
  fixture.writeDraft('请整理边界');
  assert.match(fixture.root.innerHTML, /class="quoteToken"/);
  await fixture.click({ action: 'context' });
  assert.match(fixture.root.innerHTML, /aria-expanded="true"/);
  assert.match(fixture.root.innerHTML, /class="contextRef"/);
  await fixture.submit();
  assert.equal(fixture.requests.length, 1);
  assert.match(fixture.requests[0].messages[0].content, /请整理边界[\s\S]*引用项目内容：[\s\S]*R-1 · 首页范围 · 草稿[\s\S]*仅调整首页[\s\S]*通过可访问性检查/);
  assert.doesNotMatch(fixture.requests[0].messages[0].content, /T-PRIVATE|UNSELECTED-PRIVATE-CONTENT/);
  const userMessage = fixture.data.conversations[0].messages[0];
  assert.equal(userMessage.displayContent, '请整理边界');
  assert.equal(userMessage.references.length, 1);
  assert.equal(userMessage.references[0].summary, '仅调整首页\n通过可访问性检查');
  requirement.title = '后来修改的标题';
  requirement.versions[0].original = '后来修改的范围';
  assert.equal(userMessage.references[0].title, '首页范围');
  assert.equal(userMessage.references[0].summary, '仅调整首页\n通过可访问性检查');
  assert.equal(fixture.getSession().drafts.get('').content, '');
  assert.equal(fixture.getSession().drafts.get('').references.length, 0);
});

test('已失效的引用阻止发送且保留草稿，移除后才能继续', async () => {
  const fixture = createConversationFixture({ requirements: [{ id: 'R-1', title: '待删除需求', versions: [{ original: '原范围' }] }] });
  await fixture.click({ action: 'add-reference', referenceType: 'requirement', referenceId: 'R-1' });
  fixture.writeDraft('保留这段输入');
  fixture.data.requirements.length = 0;
  await fixture.submit();
  assert.equal(fixture.requests.length, 0);
  assert.equal(fixture.saves.length, 0);
  assert.equal(fixture.data.conversations.length, 0);
  assert.equal(fixture.getSession().drafts.get('').content, '保留这段输入');
  assert.equal(fixture.getSession().drafts.get('').references.length, 1);
  assert.match(fixture.toasts.at(-1).message, /失效引用/);
  await fixture.click({ action: 'remove-reference', referenceType: 'requirement', referenceId: 'R-1' });
  await fixture.submit();
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.requests[0].messages[0].content, '保留这段输入');
});

test('取消授权或请求失败不改写原对话，不丢草稿和引用，重新生成同样受保护', async () => {
  for (const action of ['send', 'regenerate']) {
    for (const outcome of ['cancel', 'failure']) {
      const thread = createConversationThread();
      const original = structuredClone(thread);
      let authorizations = 0;
      const fixture = createConversationFixture({ conversations: [thread], requirements: [{ id: 'R-1', title: '引用范围' }],
        reply: outcome === 'cancel' ? request => askConversation(request, () => { authorizations++; return false; }, assert.fail)
          : async () => { throw new Error('模拟模型不可用'); } });
      fixture.writeDraft('还未发送的补充');
      await fixture.click({ action: 'add-reference', referenceType: 'requirement', referenceId: 'R-1' });
      const draftBefore = JSON.stringify(fixture.getSession().drafts.get('thread'));
      if (action === 'send') await fixture.submit();
      else await fixture.click({ action: 'regenerate', messageIndex: '1' });
      assert.equal(fixture.requests.length, 1, `${action}/${outcome}`);
      assert.deepEqual(thread, original, `${action}/${outcome}`);
      assert.equal(fixture.data.conversations.length, 1);
      assert.equal(fixture.getSession().selected, 'thread');
      assert.equal(fixture.getSession().pending, false);
      assert.equal(JSON.stringify(fixture.getSession().drafts.get('thread')), draftBefore);
      assert.equal(fixture.saves.length, 0);
      if (outcome === 'cancel') assert.equal(authorizations, 1);
      else assert.match(fixture.toasts.at(-1).message, /模拟模型不可用/);
    }
  }
});

test('重新生成调用原对话接口并建立独立分支，不修改后续消息或原交付', async () => {
  const thread = createConversationThread();
  const original = structuredClone(thread);
  const requirement = { id: 'R-ORIGINAL', title: '原交付', conversationId: 'thread', conversationMessageIndex: 3 };
  const fixture = createConversationFixture({ conversations: [thread], requirements: [requirement], reply: async () => '分支新方案' });
  fixture.writeDraft('未发送的新问题');
  await fixture.click({ action: 'add-reference', referenceType: 'requirement', referenceId: 'R-ORIGINAL' });
  await fixture.click({ action: 'set-provider', provider: 'claude' });
  const originalDraft = JSON.stringify(fixture.getSession().drafts.get('thread'));
  await fixture.click({ action: 'regenerate', messageIndex: '1' });
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.requests[0].provider, 'claude');
  assert.equal(fixture.requests[0].model, 'sonnet');
  assert.equal(fixture.requests[0].repoPath, '/demo');
  assert.equal(fixture.requests[0].messages.length, 1);
  assert.equal(fixture.requests[0].messages[0].content, '第一轮目标');
  assert.equal(fixture.data.conversations.length, 2);
  const branch = fixture.data.conversations[0];
  assert.notEqual(branch.id, thread.id);
  assert.match(branch.title, /重新生成/);
  assert.equal(branch.messages.length, 2);
  assert.equal(branch.messages[1].content, '分支新方案');
  assert.equal(branch.messages[1].provider, 'claude');
  assert.equal(fixture.getSession().selected, branch.id);
  assert.equal(fixture.getSession().drafts.get(branch.id).content, '');
  assert.equal(JSON.stringify(fixture.getSession().drafts.get('thread')), originalDraft);
  assert.deepEqual(thread, original);
  assert.equal(requirement.conversationId, 'thread');
  assert.equal(requirement.conversationMessageIndex, 3);
  assert.equal(fixture.saves.length, 1);
  branch.messages[0].content = '仅修改分支';
  assert.deepEqual(thread, original);
});

test('项目已切换或同路径数据被替换时，旧页面不能发送及转任务', async () => {
  for (const replacement of ['path', 'data']) {
    const thread = createConversationThread();
    const fixture = createConversationFixture({ conversations: [thread], reply: assert.fail });
    fixture.writeDraft('旧项目的草稿');
    const submit = fixture.forms['[data-chat]'].onsubmit;
    if (replacement === 'path') fixture.context.activeRepo = { name: 'other', repoPath: '/other' };
    else fixture.context.getWorkbenchData = () => ({ conversations: [], requirements: [] });
    await submit({ preventDefault() {} });
    await fixture.click({ action: 'task', messageIndex: '1' });
    assert.equal(fixture.requests.length, 0);
    assert.equal(fixture.saves.length, 0);
    assert.equal(fixture.state.tasks.length, 0);
    assert.equal(fixture.getSession().drafts.get('thread').task, undefined);
    assert.equal(fixture.getSession().drafts.get('thread').content, '旧项目的草稿');
  }
});

test('请求期间切换项目会丢弃迟到回复，不写入任一项目且原草稿可恢复', async () => {
  let resolveReply;
  const reply = new Promise(resolve => { resolveReply = resolve; });
  const thread = createConversationThread();
  const original = structuredClone(thread);
  const fixture = createConversationFixture({ conversations: [thread], reply: () => reply });
  fixture.writeDraft('待恢复草稿');
  const sending = fixture.submit();
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.getSession().pending, true);
  const otherData = { conversations: [], requirements: [] };
  fixture.context.activeRepo = { name: 'other', repoPath: '/other' };
  fixture.context.getWorkbenchData = () => otherData;
  fixture.context.renderConversations();
  resolveReply('不能串入其他项目的回复');
  await sending;
  assert.deepEqual(thread, original);
  assert.equal(fixture.data.conversations.length, 1);
  assert.equal(otherData.conversations.length, 0);
  assert.equal(fixture.saves.length, 0);
  assert.equal(fixture.getSession().pending, false);
  assert.equal(fixture.getSession().drafts.get('thread').content, '待恢复草稿');
  assert.match(fixture.toasts.at(-1).message, /未将本轮回复写入其他项目/);
});

test('置顶和归档等待持久化，保存失败恢复元数据，成功后才切换归档视图', async () => {
  for (const operation of ['pin', 'archive']) {
    for (const failure of ['false', 'throw']) {
      let completeSave;
      const pendingSave = new Promise((resolve, reject) => {
        completeSave = () => failure === 'throw' ? reject(new Error('模拟保存失败')) : resolve(false);
      });
      const thread = createConversationThread();
      const fixture = createConversationFixture({ conversations: [thread], reply: assert.fail, persist: () => pendingSave });
      await fixture.click({ action: 'manage-thread', threadId: 'thread' });
      fixture.dialogs.at(-1).content.onclick({ target: { closest: () => ({ dataset: { manage: operation } }) } });
      const metadataKey = operation === 'pin' ? 'pinned' : 'archived';
      assert.equal(fixture.saves.length, 1);
      assert.equal(fixture.saves[0].conversations[0][metadataKey], true);
      assert.equal(fixture.getSession().archived, false);
      completeSave();
      await new Promise(setImmediate);
      assert.equal(Object.hasOwn(thread, metadataKey), false);
      assert.equal(fixture.getSession().archived, false);
      assert.match(fixture.toasts.at(-1).message, /保存/);
      assert.equal(fixture.requests.length, 0);
    }
  }
  const thread = createConversationThread();
  const fixture = createConversationFixture({ conversations: [thread], reply: assert.fail });
  for (const operation of ['pin', 'archive']) {
    await fixture.click({ action: 'manage-thread', threadId: 'thread' });
    fixture.dialogs.at(-1).content.onclick({ target: { closest: () => ({ dataset: { manage: operation } }) } });
    await new Promise(setImmediate);
  }
  assert.equal(thread.pinned, true);
  assert.equal(thread.archived, true);
  assert.equal(fixture.getSession().archived, true);
  assert.equal(fixture.saves.length, 2);
  assert.equal(fixture.requests.length, 0);
  assert.match(fixture.root.innerHTML, /<h1>已归档<\/h1>/);
});
