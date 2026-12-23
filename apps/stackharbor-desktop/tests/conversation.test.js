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
  vm.runInContext(readFileSync(require.resolve('../src/renderer/conversations'), 'utf8'), context);
  context.renderConversations();
  assert.match(root.innerHTML, /value="codex" selected/);
  assert.match(root.innerHTML, /conversation-context-rail/);
  assert.match(root.innerHTML, /Agent 配置/);
  assert.match(root.innerHTML, /下一步/);
  assert.match(root.innerHTML, /conversation-back-button/);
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
  click({ action: 'scope' });
  assert.match(root.innerHTML, /范围：\n不做事项：\n验收标准：/);
  assert.equal(requests.length, 2);
  click({ action: 'task' });
  assert.equal(state.tasks.length, 0);
  await forms['[data-task]'].onsubmit(event);
  assert.equal(state.tasks[0].conversationId, 'thread');
  assert.equal(state.tasks[0].provider, 'codex');
  assert.equal(state.tasks[0].model, 'gpt-6.1-sol');
  assert.match(state.tasks[0].prompt, /目标[\s\S]*补充/);
  assert.match(state.tasks[0].prompt, /Codex：建议[\s\S]*Claude：建议/);
  assert.equal(state.tasks[0].status, 'queued');
  click({ action: 'requirement' });
  assert.equal(data.requirements[0].conversationId, 'thread');
  assert.match(data.requirements[0].text, /补充/);
  state.tasks[0].status = 'approved';
  click({ progress: 'T-01' });
  assert.equal(state.selectedTriageId, 'T-01');
  assert.equal(state.activeTab, 'triage');
});

test('整队列确认包含冷却任务与仓库限制，混排或安排变化时不触发启动入口', () => {
  let starts = 0;
  const root = { querySelector: () => ({}) };
  const state = { totalBudget: 10, maxConcurrency: 2, protectedPaths: ['.env*'], stopTime: '07:30', verifyCmd: 'npm test', tasks: [
    { id: 'A', title: '首页', conversationId: 'thread', status: 'queued', provider: 'claude', budget: 2 },
    { id: 'B', title: '重试', requirementId: 'R', status: 'cooling_down', provider: 'codex' },
  ] };
  const data = { conversations: [{ id: 'thread', title: '目标' }], requirements: [{ id: 'R', conversationId: 'thread' }] };
  const context = vm.createContext({ state, activeRepo: { name: 'demo', repoPath: '/demo' }, desktop: { askConversation: assert.fail },
    demoMode: false, activeSchedule: null,
    document: { getElementById: id => id === 'toggleShiftBtn' ? { click() { starts++; } } : root, addEventListener() {} },
    getAiDefaults: provider => ({ provider: provider || 'codex', model: '' }),
    getWorkbenchData: () => data, switchingRepo: false, startingShift: false, backgroundActive: false, loadFailed: false,
    lastSaveFailed: false, escapeHtml: String, statusMeta: {}, triageStatuses: [], showToast() {}, switchTab(tab) { state.activeTab = tab; } });
  vm.runInContext(readFileSync(require.resolve('../src/renderer/conversations'), 'utf8'), context);
  vm.runInContext(readFileSync(require.resolve('../src/renderer/task-execution'), 'utf8'), context);
  const click = action => root.onclick({ target: { closest: () => ({ dataset: { action } }) } });
  context.renderConversations();
  for (const label of ['/demo', '整队列共 2 项', '并发上限 2', '.env*', '07:30', 'npm test', 'A · 首页', 'B · 重试']) assert.ok(root.innerHTML.includes(label));
  assert.doesNotMatch(root.innerHTML, /预算|次数上限|分钟上限/);
  state.maxConcurrency = 1;
  click('start');
  assert.equal(starts, 0);
  click('start');
  assert.equal(starts, 1);
  assert.deepEqual([...context.getTaskExecutionDraft().selection], ['A', 'B']);
  state.tasks.push({ id: 'C', title: '外部', status: 'cooling_down', provider: 'codex' });
  click('start');
  assert.match(root.innerHTML, /其他来源 · C · 外部/);
  assert.doesNotMatch(root.innerHTML, /data-action="start"/);
  click('start');
  assert.equal(starts, 1);
  click('queue');
  assert.equal(state.activeTab, 'queue');
});
