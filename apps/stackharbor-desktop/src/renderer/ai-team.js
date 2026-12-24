'use strict';

const aiTeam = (() => {
  const fieldClass = 'harbor-ai-control w-full bg-obsidian-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-slate-200';
  const kindLabels = { plan: '规划', execute: '执行', review: '审查' };
  const directoryLabels = { roles: '角色与提示词', skills: 'Skills', servers: 'MCP 连接', accounts: '账号状态' };
  const roleFilters = { all: '全部角色', plan: '规划', execute: '执行', review: '审查', personal: '个人角色', enabled: '项目已启用' };
  let store = { version: 1, revision: 0, roles: [], skills: [], servers: [], accounts: [], projects: {} };
  let initialized = false;
  let initialization = null;
  let loadingError = '';
  let directory = 'roles';
  let roleFilter = 'all';
  let roleEditorOpen = false;
  let selectedId = '';
  let draft = null;
  let draftChanged = false;
  let draftError = '';
  let pendingAction = '';
  let notice = '';
  let renderedSignature = '';
  let renderedRoot = null;
  let projectDialog = null;
  let taskFields = null;
  let taskFormSubmission = null;
  const inspections = new Map();

  function getBridge() {
    return typeof desktop !== 'undefined' ? desktop : globalThis.window?.nightshiftDesktop;
  }

  function getProjectPath() {
    if (typeof demoMode !== 'undefined' && demoMode) return '';
    return typeof activeRepo !== 'undefined' ? activeRepo?.repoPath || '' : '';
  }

  function isExecutionLocked() {
    return Boolean((typeof state !== 'undefined' && state?.shiftActive) ||
      (typeof backgroundActive !== 'undefined' && backgroundActive) ||
      (typeof startingShift !== 'undefined' && startingShift) ||
      (typeof switchingRepo !== 'undefined' && switchingRepo) ||
      (typeof inFlight !== 'undefined' && inFlight.size) ||
      (typeof localActionId !== 'undefined' && localActionId));
  }

  function canModify() {
    return initialized && !loadingError && !pendingAction && !isExecutionLocked() && Boolean(getBridge());
  }

  function safeText(value) {
    return typeof redactSecrets === 'function' ? redactSecrets(value) : '操作失败，请检查桌面连接后重试。';
  }

  function reportError(error) {
    const message = safeText(error?.message || error);
    if (typeof showToast === 'function') showToast(message, 'amber');
    return message;
  }

  function requireText(value, label, maximum = 20000, required = false) {
    if (typeof value !== 'string' || value.length > maximum || (required && !value.trim())) {
      throw new Error(`${label}${required ? '不能为空，且' : ''}必须是长度不超过 ${maximum} 的文本。`);
    }
    return value.trim();
  }

  function readIdentifiers(values, label) {
    if (!Array.isArray(values) || values.some(value => typeof value !== 'string' || !value.trim() || value.length > 200)) {
      throw new Error(`${label}必须是明确的标识列表。`);
    }
    return [...new Set(values.map(value => value.trim()))];
  }

  function readCommands(values) {
    const commands = typeof values === 'string' ? values.split('\n').map(value => value.trim()).filter(Boolean) : values;
    return readIdentifiers(commands || [], '命令');
  }

  function buildPermissions(input = {}) {
    return { read: input.read === true, write: input.write === true, commands: readCommands(input.commands) };
  }

  function buildRoleEntry(input) {
    if (!Object.hasOwn(kindLabels, input.kind)) throw new Error('请选择规划、执行或审查职责。');
    if (!['codex', 'claude'].includes(input.provider)) throw new Error('执行器仅支持 Codex CLI 或 Claude Code。');
    const permissions = buildPermissions(input.permissions);
    const mcpTools = readIdentifiers(input.mcpTools || [], 'MCP 工具');
    if (input.kind !== 'execute' && permissions.write) throw new Error('规划和审查角色不能申请写入权限。');
    if ((input.kind !== 'execute' || !permissions.write) && permissions.commands.length) throw new Error('只读角色不能申请命令权限。');
    if ((input.kind !== 'execute' || !permissions.write) && mcpTools.length) {
      throw new Error('只读角色当前不能使用 MCP；不能依据远端的 readOnly 声明授予权限。');
    }
    return {
      id: requireText(input.id, '角色标识', 120, true),
      name: requireText(input.name, '角色名称', 100, true),
      kind: input.kind,
      instructions: requireText(input.instructions || '', '角色提示词'),
      input: requireText(input.input || '', '输入约定', 8000),
      output: requireText(input.output || '', '输出约定', 8000),
      provider: input.provider,
      model: requireText(input.model || '', '模型 ID', 100),
      permissions,
      skillIds: readIdentifiers(input.skillIds || [], 'Skills'),
      mcpTools,
      accountId: requireText(input.accountId || `${input.provider}-cli`, '账号引用', 120, true),
      enabled: input.enabled !== false,
    };
  }

  function buildSkillEntry(input) {
    return { id: requireText(input.id, 'Skill 标识', 120, true), name: requireText(input.name, 'Skill 名称', 100, true),
      body: requireText(input.body || '', 'Skill 正文', 30000, true), enabled: input.enabled !== false };
  }

  function parseObject(value, label) {
    let parsed;
    try { parsed = typeof value === 'string' ? JSON.parse(value) : value; }
    catch { throw new Error(`${label}不是有效的 JSON 对象。`); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${label}必须是 JSON 对象。`);
    return parsed;
  }

  function buildServerEntry(input) {
    let endpoint;
    try { endpoint = new URL(input.url); }
    catch { throw new Error('请填写有效的 MCP HTTP 地址。'); }
    const localHttp = endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    if ((endpoint.protocol !== 'https:' && !localHttp) || endpoint.username || endpoint.password || endpoint.hash) {
      throw new Error('MCP 仅支持 HTTPS 或本机 HTTP，地址不能包含账号密码或片段。凭据请使用既有安全存储。');
    }
    if ([...endpoint.searchParams.keys()].some(name => /token|secret|password|credential|authorization|api[_-]?key|^(?:key|auth)$/i.test(name))) {
      throw new Error('MCP 地址不能包含凭据查询参数，请使用已有安全凭据入口。');
    }
    if (!Array.isArray(input.tools)) throw new Error('请显式登记 MCP 工具定义。');
    const toolNames = new Set();
    const tools = input.tools.map(tool => {
      const name = requireText(tool.name, '工具名称', 100, true);
      if (toolNames.has(name)) throw new Error(`工具名称重复：${name}`);
      toolNames.add(name);
      const inputSchema = parseObject(tool.inputSchema, '工具输入 Schema');
      if (inputSchema.type !== undefined && inputSchema.type !== 'object') throw new Error('工具 inputSchema 必须描述对象参数。');
      return { name, description: requireText(tool.description || '', '工具说明', 2000),
        inputSchema, readOnly: tool.readOnly === true,
        bindings: parseObject(tool.bindings, '工具参数绑定'),
        ...(tool.projectRepoPath?.trim() ? { projectRepoPath: requireText(tool.projectRepoPath, '所属本地项目', 8192, true) } : {}) };
    });
    return { id: requireText(input.id, '连接标识', 120, true), name: requireText(input.name, '连接名称', 100, true),
      url: endpoint.href, tools, enabled: input.enabled !== false };
  }

  function buildProjectGrant(input) {
    const providers = readIdentifiers(input.providers || [], '执行器');
    if (providers.some(provider => !['codex', 'claude'].includes(provider))) throw new Error('项目执行器无效。');
    return { roleIds: readIdentifiers(input.roleIds || [], '角色'), providers,
      accountIds: readIdentifiers(input.accountIds || [], '账号'), skillIds: readIdentifiers(input.skillIds || [], 'Skills'),
      mcpTools: readIdentifiers(input.mcpTools || [], 'MCP 工具'), permissions: buildPermissions(input.permissions) };
  }

  function parseTeamPlan(value) {
    if (value == null || (typeof value === 'string' && !value.trim())) return null;
    let parsed;
    try { parsed = typeof value === 'string' ? JSON.parse(value) : value; }
    catch { throw new Error('协作计划 JSON 无效，请检查引号、逗号和括号。'); }
    const steps = Array.isArray(parsed) ? parsed : parsed?.steps;
    if (!Array.isArray(parsed) && (!parsed || Object.keys(parsed).some(key => key !== 'steps'))) {
      throw new Error('协作计划只允许 steps，不接受执行权限或运行状态。');
    }
    if (!Array.isArray(steps) || !steps.length || steps.length > 12) throw new Error('协作计划需要 1 至 12 个步骤。');
    const allowedFields = ['stepId', 'roleId', 'title', 'prompt', 'dependsOn'];
    return { steps: steps.map(step => {
      if (!step || typeof step !== 'object' || Array.isArray(step) || Object.keys(step).some(key => !allowedFields.includes(key))) {
        throw new Error('每步只允许 stepId、roleId、title、prompt、dependsOn。角色版本和权限由宿主核定。');
      }
      return { stepId: requireText(step.stepId, '步骤标识', 100, true), roleId: requireText(step.roleId, '步骤角色', 120, true),
        title: requireText(step.title, '步骤标题', 200, true), prompt: requireText(step.prompt, '步骤指令', 20000, true),
        dependsOn: readIdentifiers(step.dependsOn, '前置步骤') };
    }) };
  }

  function acceptStore(value) {
    if (!value || value.version !== 1 || value.revision == null ||
      ['roles', 'skills', 'servers', 'accounts'].some(key => !Array.isArray(value[key])) || !value.projects || typeof value.projects !== 'object') {
      throw new Error('团队目录格式无效，请重新加载；不会覆盖现有配置。');
    }
    store = value;
    loadingError = '';
  }

  function appendElement(parent, tag, text = '', classes = '') {
    const element = document.createElement(tag);
    element.className = classes;
    if (text) element.textContent = text;
    parent.append(element);
    return element;
  }

  function appendButton(parent, text, action, options = {}) {
    const button = appendElement(parent, 'button', text, options.primary ? 'primary-button' : 'secondary-button');
    button.type = 'button';
    button.disabled = Boolean(options.disabled);
    button.onclick = action;
    return button;
  }

  function appendIcon(parent, name, classes = '') {
    const icon = appendElement(parent, 'i', '', `harbor-ai-icon ${classes}`);
    icon.setAttribute('data-lucide', name);
    icon.setAttribute('aria-hidden', 'true');
    return icon;
  }

  function appendField(parent, label, name, value, options = {}) {
    const wrapper = appendElement(parent, 'label', label, 'harbor-ai-field block space-y-2 text-sm');
    const control = appendElement(wrapper, options.multiline ? 'textarea' : 'input', '', fieldClass + (options.mono ? ' font-mono' : ''));
    control.name = name;
    control.value = value ?? '';
    control.disabled = Boolean(options.disabled);
    if (options.multiline) control.rows = options.rows || 3;
    if (options.maximum) control.maxLength = options.maximum;
    if (options.placeholder) control.placeholder = options.placeholder;
    if (options.required) control.required = true;
    if (options.mono) control.spellcheck = false;
    control.oninput = () => options.onchange?.(control.value);
    return control;
  }

  function appendSelect(parent, label, name, value, choices, disabled, onchange) {
    const wrapper = appendElement(parent, 'label', label, 'harbor-ai-field block space-y-2 text-sm');
    const select = appendElement(wrapper, 'select', '', fieldClass);
    select.name = name;
    for (const choice of choices) {
      const option = appendElement(select, 'option', choice.label);
      option.value = choice.value;
      option.disabled = Boolean(choice.disabled);
    }
    select.value = value || '';
    select.disabled = Boolean(disabled);
    select.onchange = () => onchange?.(select.value);
    return select;
  }

  function appendCheckbox(parent, text, checked, disabled, onchange) {
    const label = appendElement(parent, 'label', '', 'harbor-ai-check flex items-start gap-2 text-sm break-words');
    const control = appendElement(label, 'input');
    control.type = 'checkbox';
    control.checked = Boolean(checked);
    control.disabled = Boolean(disabled);
    appendElement(label, 'span', text);
    control.onchange = () => onchange(control.checked);
    return control;
  }

  function appendPanel(parent, title, description, iconName) {
    const panel = appendElement(parent, 'section', '', 'work-panel harbor-ai-panel');
    const heading = appendElement(panel, 'div', '', 'panel-heading');
    const titleRow = appendElement(heading, 'div', '', 'panel-title');
    if (iconName) {
      const icon = appendElement(appendElement(titleRow, 'span', '', 'panel-icon'), 'i', '', 'w-4 h-4');
      icon.setAttribute('data-lucide', iconName);
    }
    const titleText = appendElement(titleRow, 'div');
    appendElement(titleText, 'h2', title);
    if (description) appendElement(titleText, 'p', description);
    return panel;
  }

  function setDraftValue(name, value) {
    draft[name] = value;
    draftChanged = true;
    draftError = '';
    const status = renderedRoot?.querySelector('[data-team-draft-status]');
    if (status) status.textContent = '有未保存的全局修改；不会自动给项目授权。';
  }

  function canLeaveDraft() {
    return !draftChanged || globalThis.window?.confirm('放弃尚未保存的全局修改？') === true;
  }

  function selectEntry(identifier, nextDirectory = directory) {
    if (pendingAction || !canLeaveDraft()) return;
    directory = nextDirectory;
    roleEditorOpen = directory === 'roles' && Boolean(identifier);
    selectedId = identifier || store[directory]?.[0]?.id || '';
    draft = selectedId ? structuredClone(store[directory]?.find(entry => entry.id === selectedId) || null) : null;
    draftChanged = false;
    draftError = '';
    notice = '';
    render(true);
  }

  function createDraft(copy) {
    if (!canModify() || !canLeaveDraft()) return;
    const identifier = `custom-${globalThis.crypto.randomUUID()}`;
    if (copy) {
      const { version, preset, ...content } = copy;
      draft = { ...structuredClone(content), id: identifier, name: `${copy.name} · 副本`, enabled: true };
    } else if (directory === 'roles') {
      draft = { id: identifier, name: '', kind: 'execute', instructions: '', input: '', output: '', provider: 'codex', model: '',
        permissions: { read: false, write: false, commands: [] }, skillIds: [], mcpTools: [], accountId: 'codex-cli', enabled: true };
    } else if (directory === 'skills') draft = { id: identifier, name: '', body: '', enabled: true };
    else draft = { id: identifier, name: '', url: '', tools: [], enabled: true };
    selectedId = identifier;
    roleEditorOpen = directory === 'roles';
    draftChanged = true;
    draftError = '';
    notice = '';
    render(true);
  }

  async function initialize() {
    if (initialization) return initialization;
    initialization = (async () => {
      pendingAction = 'load';
      render(true);
      try {
        const bridge = getBridge();
        if (!bridge?.loadTeam) throw new Error('请在支持 AI 团队的桌面应用中加载目录。演示页面不会保存授权。');
        acceptStore(await bridge.loadTeam());
        if (!draft) {
          selectedId = store[directory]?.[0]?.id || '';
          draft = structuredClone(store[directory]?.[0] || null);
        }
      } catch (error) { loadingError = reportError(error); }
      finally {
        initialized = true;
        pendingAction = '';
        render(true);
        refreshTaskFields();
      }
    })();
    try { await initialization; }
    finally { initialization = null; }
  }

  async function saveEntry(inputOverride) {
    if (!canModify() || !draft || draft.preset) return;
    const requestedDirectory = directory;
    try {
      const buildEntry = { roles: buildRoleEntry, skills: buildSkillEntry, servers: buildServerEntry }[requestedDirectory];
      const input = buildEntry(inputOverride || draft);
      const revision = store.revision;
      pendingAction = 'save-entry';
      draftError = '';
      render(true);
      const nextStore = await getBridge().saveTeamEntry(requestedDirectory, input, revision);
      if (nextStore?.canceled) { notice = '已取消保存，原目录和项目授权不变。'; return; }
      acceptStore(nextStore);
      selectedId = input.id;
      draft = structuredClone(store[requestedDirectory].find(entry => entry.id === input.id) || input);
      draftChanged = false;
      notice = requestedDirectory === 'roles' ? '全局定义已保存为新版本；项目授权与既有任务未被改写。' :
        '能力已保存为新版本。请重新保存引用角色并再次确认项目授权，以采用此版本；历史快照不变。';
    } catch (error) { draftError = reportError(error); }
    finally { pendingAction = ''; render(true); refreshTaskFields(); }
  }

  function appendPermissionFields(parent, permissions, disabled, onchange, options = {}) {
    const section = appendElement(parent, 'fieldset', '', 'harbor-ai-permissions space-y-3');
    appendElement(section, 'legend', '申请的项目权限', 'font-semibold text-sm');
    const flags = appendElement(section, 'div', '', 'flex flex-wrap gap-4');
    appendCheckbox(flags, '读取项目文件', permissions.read, disabled, checked => onchange('read', checked));
    appendCheckbox(flags, '写入隔离工作区', permissions.write, disabled || options.readonly, checked => onchange('write', checked));
    appendField(section, '允许的命令（每行一项，默认无命令权限）', 'commands',
      Array.isArray(permissions.commands) ? permissions.commands.join('\n') : permissions.commands,
      { multiline: true, mono: true, disabled: disabled || options.readonly || options.noCommands, rows: 2, onchange: value => onchange('commands', value) });
    return section;
  }

  function getToolChoices() {
    return store.servers.flatMap(server => (server.tools || []).map(tool => ({
      value: `${server.id}:${tool.name}`, label: `${server.name} / ${tool.name}${server.enabled === false ? '（连接已停用）' : ''}`,
    })));
  }

  function appendChecklist(parent, title, choices, selected, disabled, onchange) {
    const section = appendElement(parent, 'fieldset', '', 'harbor-ai-checklist space-y-2');
    appendElement(section, 'legend', title, 'font-semibold text-sm');
    const completeChoices = [...choices];
    for (const identifier of selected) {
      if (!completeChoices.some(choice => choice.value === identifier)) completeChoices.push({ value: identifier, label: `${identifier}（已不可用，可撤销）` });
    }
    if (!completeChoices.length) appendElement(section, 'p', '尚无可登记条目。', 'text-xs text-slate-400');
    for (const choice of completeChoices) appendCheckbox(section, choice.label, selected.includes(choice.value), disabled || (choice.disabled && !selected.includes(choice.value)), checked => {
      const next = checked ? [...selected, choice.value] : selected.filter(identifier => identifier !== choice.value);
      selected = [...new Set(next)];
      onchange(selected);
    });
    return section;
  }

  function renderRoleEditor(parent, disabled) {
    const identity = appendElement(parent, 'div', '', 'harbor-ai-two');
    appendField(identity, '角色名称', 'name', draft.name, { disabled, required: true, maximum: 100, onchange: value => setDraftValue('name', value) });
    appendSelect(identity, '职责', 'kind', draft.kind, Object.entries(kindLabels).map(([value, label]) => ({ value, label })), disabled, value => {
      if (value !== 'execute') { draft.permissions.write = false; draft.permissions.commands = []; }
      setDraftValue('kind', value); render(true);
    });
    appendField(parent, '角色提示词 / Instructions', 'instructions', draft.instructions, { disabled, multiline: true, rows: 3,
      maximum: 20000, onchange: value => setDraftValue('instructions', value) });
    const contracts = appendElement(parent, 'div', '', 'harbor-ai-two');
    appendField(contracts, '输入约定', 'input', draft.input, { disabled, multiline: true, maximum: 8000, onchange: value => setDraftValue('input', value) });
    appendField(contracts, '输出约定', 'output', draft.output, { disabled, multiline: true, maximum: 8000, onchange: value => setDraftValue('output', value) });
    const defaults = appendElement(parent, 'div', '', 'harbor-ai-two');
    appendSelect(defaults, '默认执行器', 'provider', draft.provider,
      [{ value: 'codex', label: 'Codex CLI' }, { value: 'claude', label: 'Claude Code' }], disabled, value => {
        const previousProvider = draft.provider;
        setDraftValue('provider', value);
        if (draft.accountId === `${previousProvider}-cli`) draft.accountId = `${value}-cli`;
        render(true);
      });
    appendField(defaults, '默认模型 ID', 'model', draft.model, { disabled, mono: true, maximum: 100,
      placeholder: '留空沿用项目路由 / 全局默认', onchange: value => setDraftValue('model', value) });
    const accounts = store.accounts.filter(account => account.provider === draft.provider).map(account => ({ value: account.id, label: `${account.name} · ${account.source}` }));
    if (!accounts.some(account => account.value === draft.accountId)) accounts.push({ value: draft.accountId, label: `${draft.accountId}（状态待检查）` });
    appendSelect(parent, '账号来源引用', 'accountId', draft.accountId, accounts, disabled, value => setDraftValue('accountId', value));
    appendPermissionFields(parent, draft.permissions, disabled, (name, value) => {
      draft.permissions[name] = value;
      if (name === 'write' && !value) draft.permissions.commands = [];
      setDraftValue('permissions', draft.permissions);
      if (name === 'write') render(true);
    }, { readonly: draft.kind !== 'execute', noCommands: !draft.permissions.write });
    appendChecklist(parent, '引用 Skills（仅注入经确认的正文）', store.skills.map(skill => ({ value: skill.id,
      label: `${skill.name} · v${skill.version}${skill.enabled === false ? '（已停用）' : ''}` })), draft.skillIds || [], disabled,
    values => setDraftValue('skillIds', values));
    const readonlyRole = draft.kind !== 'execute' || !draft.permissions.write;
    appendChecklist(parent, '引用 MCP 工具', getToolChoices().map(choice => ({ ...choice, disabled: readonlyRole })), draft.mcpTools || [], disabled,
      values => setDraftValue('mcpTools', values));
    appendElement(parent, 'p', readonlyRole ? '只读角色不能申请写入、命令或 MCP。远端 readOnly 仅是声明，不能证明无副作用；如有旧工具引用，请取消勾选。' :
      '工具仍须在当前项目单独授权，并由宿主逐次校验参数绑定。连接成功不等于授权。', 'text-xs text-slate-400');
  }

  function renderServerEditor(parent, disabled) {
    appendField(parent, '连接名称', 'name', draft.name, { disabled, required: true, maximum: 100, onchange: value => setDraftValue('name', value) });
    appendField(parent, 'MCP HTTP 地址', 'url', draft.url, { disabled, mono: true,
      placeholder: 'https://example.com/mcp 或 http://127.0.0.1:端口/mcp', onchange: value => setDraftValue('url', value) });
    appendElement(parent, 'p', '首批仅支持 HTTPS 与本机 HTTP。请勿把令牌、密码或 API Key 写入地址、说明或绑定；账号使用已有安全凭据入口。', 'text-xs text-slate-400');
    appendElement(parent, 'h3', '显式登记工具定义', 'font-semibold');
    appendElement(parent, 'p', '不会自动批准服务器的全部工具。inputSchema 与 bindings 均需手工确认。本机工具可绑定项目真实路径；远端工具须填写所属本地项目，再固定 projectId、仓库标识或资料 URL 等真实范围。不会把本地路径伪装成远端项目 ID。', 'text-xs text-slate-400');
    if (!draft.tools.length) appendElement(parent, 'p', '尚未登记工具；空连接不会提供任何可用工具。', 'text-sm text-slate-400');
    draft.tools.forEach((tool, index) => {
      const section = appendElement(parent, 'fieldset', '', 'border border-slate-800 rounded-lg p-3 space-y-3');
      appendElement(section, 'legend', `工具 ${index + 1}`, 'text-xs text-slate-400');
      const updateTool = (name, value) => { tool[name] = value; setDraftValue('tools', draft.tools); };
      appendField(section, '工具名称', `toolName-${index}`, tool.name, { disabled, maximum: 100, onchange: value => updateTool('name', value) });
      appendField(section, '说明', `toolDescription-${index}`, tool.description, { disabled, maximum: 2000, onchange: value => updateTool('description', value) });
      appendField(section, '所属本地项目真实路径（远端范围映射时必填）', `toolProject-${index}`, tool.projectRepoPath || '',
        { disabled, mono: true, maximum: 8192, placeholder: getProjectPath() || '/本地项目真实路径', onchange: value => updateTool('projectRepoPath', value) });
      appendField(section, 'inputSchema（JSON 对象）', `toolSchema-${index}`,
        typeof tool.inputSchema === 'string' ? tool.inputSchema : JSON.stringify(tool.inputSchema, null, 2),
        { disabled, multiline: true, mono: true, rows: 4, onchange: value => updateTool('inputSchema', value) });
      appendField(section, 'bindings（JSON 对象）', `toolBindings-${index}`,
        typeof tool.bindings === 'string' ? tool.bindings : JSON.stringify(tool.bindings, null, 2),
        { disabled, multiline: true, mono: true, rows: 3, onchange: value => updateTool('bindings', value) });
      appendCheckbox(section, '服务器声明只读（仅供参考，不构成授权）', tool.readOnly, disabled, checked => updateTool('readOnly', checked));
      appendButton(section, '移除此工具定义', () => {
        if (!canModify()) return;
        draft.tools.splice(index, 1); setDraftValue('tools', draft.tools); render(true);
      }, { disabled });
    });
    appendButton(parent, '添加工具定义', () => {
      if (!canModify()) return;
      draft.tools.push({ name: '', description: '', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, readOnly: false, bindings: {} });
      setDraftValue('tools', draft.tools); render(true);
    }, { disabled });
    const savedServer = store.servers.find(server => server.id === draft.id);
    if (savedServer && !draftChanged) appendButton(parent, '设置或删除此连接的安全令牌', () => showServerCredential(savedServer), { disabled: !canModify() });
    appendButton(parent, pendingAction === `inspect-server:${draft.id}` ? '正在检查连接…' : '测试已保存的连接',
      () => inspectConnection('server', draft.id), { disabled: !canModify() || !savedServer || draftChanged || savedServer.enabled === false });
    appendElement(parent, 'p', '测试仅检查已保存的连接，不授权工具、不执行团队任务；有修改请先保存。', 'text-xs text-slate-400');
    renderInspection(parent, inspections.get(`server:${draft.id}`));
  }

  function showServerCredential(server) {
    if (!canModify()) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'modal-surface max-w-lg m-auto p-5 space-y-3';
    appendElement(dialog, 'h2', `${server.name} · 安全令牌`, 'font-semibold');
    appendElement(dialog, 'p', '可选 Bearer 令牌，仅保存在系统钥匙串保护的加密文件，不回显、不写入角色或报告。OAuth 交互登录暂不支持。', 'text-xs text-slate-400');
    const input = appendElement(dialog, 'input', '', fieldClass);
    input.type = 'password';
    input.autocomplete = 'off';
    input.setAttribute('aria-label', 'MCP Bearer 令牌');
    const status = appendElement(dialog, 'p', '', 'text-xs text-slate-400');
    async function configure(removing) {
      if (!canModify()) return;
      if (removing && globalThis.window?.confirm('确认删除此服务器的安全令牌？') !== true) return;
      const value = removing ? '' : input.value.trim();
      input.value = '';
      if (!removing && !value) { status.textContent = '请输入令牌。'; return; }
      pendingAction = 'server-credential';
      try {
        await getBridge().configureTeamServerCredential(server.id, value);
        status.textContent = removing ? '已删除令牌。' : '令牌已加密保存，不会回显。';
      } catch { status.textContent = '凭据保存失败，请检查系统钥匙串。'; }
      finally { pendingAction = ''; }
    }
    appendButton(dialog, '保存令牌', () => configure(false), { primary: true });
    appendButton(dialog, '删除令牌', () => configure(true));
    appendButton(dialog, '关闭', () => dialog.close());
    dialog.onclose = () => { input.value = ''; dialog.remove(); };
    document.body.append(dialog);
    dialog.showModal();
  }

  function renderInspection(parent, result) {
    if (!result) return;
    const description = appendElement(parent, 'div', '', 'rounded-lg bg-obsidian-950 p-3 space-y-2 text-sm');
    description.setAttribute('role', 'status');
    appendElement(description, 'p', safeText(result.message || (result.ok ? '检查完成。' : '尚未确认连接状态。')));
    const metadata = [result.provider, result.status, result.source,
      typeof result.installed === 'boolean' && `CLI ${result.installed ? '已安装' : '未安装'}`,
      typeof (result.authenticated ?? result.loggedIn) === 'boolean' && `登录${(result.authenticated ?? result.loggedIn) ? '已确认' : '未确认'}`,
      typeof result.stored === 'boolean' && `安全凭据${result.stored ? '已保存' : '未保存'}`];
    appendElement(description, 'p', safeText(metadata.filter(Boolean).join(' · ')), 'text-xs text-slate-400 break-words');
    if (Array.isArray(result.tools)) appendElement(description, 'p', safeText(`服务返回 ${result.tools.length} 个工具：${result.tools.map(tool => tool.name).join('、') || '无'}。仅供核对，不会自动登记或授权。`), 'text-xs text-slate-400 break-words');
  }

  async function inspectConnection(type, identifier) {
    if (!canModify()) return;
    const bridge = getBridge();
    const inspectionKey = `${type}:${identifier}`;
    pendingAction = `inspect-${inspectionKey}`;
    render(true);
    try {
      const result = type === 'server' ? await bridge.inspectTeamServer(identifier) : await bridge.inspectTeamConnection(identifier);
      inspections.set(inspectionKey, result || { message: '未返回连接状态。' });
    } catch (error) { inspections.set(inspectionKey, { ok: false, message: reportError(error) }); }
    finally { pendingAction = ''; render(true); }
  }

  function renderAccounts(parent) {
    const panel = appendPanel(parent, '执行器与账号来源', '这里只显示安全引用与只读连接状态，不收集或回显密码。', 'key-round');
    const content = appendElement(panel, 'div', '', 'p-5 space-y-4');
    appendButton(content, '打开既有安全凭据设置', () => {
      if (canModify() && typeof showCredentialsSettings === 'function') showCredentialsSettings();
    }, { disabled: !canModify() || typeof showCredentialsSettings !== 'function' });
    for (const provider of ['codex', 'claude']) {
      const section = appendElement(content, 'section', '', 'border border-slate-800 rounded-lg p-4 space-y-3');
      appendElement(section, 'h3', provider === 'codex' ? 'Codex CLI' : 'Claude Code', 'font-semibold');
      const accounts = store.accounts.filter(account => account.provider === provider);
      if (!accounts.length) appendElement(section, 'p', '尚无账号来源引用，请先检查 CLI 登录或安全凭据状态。', 'text-sm text-slate-400');
      for (const account of accounts) appendElement(section, 'p', `${account.name} · ${account.source === 'cli' ? 'CLI 登录' : '安全存储'} · ${account.id}`, 'text-sm break-words');
      appendButton(section, pendingAction === `inspect-account:${provider}` ? '正在检查…' : '检查登录与安全账号状态',
        () => inspectConnection('account', provider), { disabled: !canModify() });
      renderInspection(section, inspections.get(`account:${provider}`));
    }
    appendElement(content, 'p', '检查不会请求模型、修改 CLI 配置或启用 CLI 自带的 Skills、MCP、Hooks、Plugins。账号仍需在项目中显式授权。', 'text-xs text-slate-400');
  }

  function renderRoleCards(parent) {
    const grantedRoles = store.projects[getProjectPath()]?.roleIds || [];
    const roles = store.roles.filter(role => {
      if (roleFilter === 'all') return true;
      if (roleFilter === 'personal') return !role.preset;
      if (roleFilter === 'enabled') return role.enabled !== false && grantedRoles.includes(role.id);
      return role.kind === roleFilter;
    });
    const grid = appendElement(parent, 'div', '', 'harbor-team-grid');
    for (const role of roles) {
      const enabled = role.enabled !== false && grantedRoles.includes(role.id);
      const card = appendButton(grid, '', () => selectEntry(role.id), { disabled: Boolean(pendingAction) });
      card.className = 'harbor-role-card';
      card.setAttribute('data-team-role', role.id);
      const heading = appendElement(card, 'div', '', 'harbor-ai-between');
      const badge = appendElement(heading, 'span', '', `harbor-ai-badge harbor-ai-kind-${role.kind}`);
      appendIcon(badge, { plan: 'clipboard-list', execute: 'code-2', review: 'shield-check' }[role.kind]);
      appendElement(badge, 'span', kindLabels[role.kind]);
      const status = appendElement(heading, 'span', '', 'harbor-role-status');
      if (enabled) appendElement(status, 'span', '', 'harbor-ai-dot');
      let statusLabel = role.preset ? '预设' : '个人';
      if (enabled) statusLabel = '已启用';
      else if (role.enabled === false) statusLabel = '已停用';
      appendElement(status, 'span', statusLabel);
      appendElement(card, 'h2', role.name);
      appendElement(card, 'p', role.instructions || '尚未填写角色职责与提示词。', 'harbor-role-description');
      const metadata = appendElement(card, 'div', '', 'harbor-role-metadata');
      appendIcon(metadata, role.provider === 'claude' ? 'asterisk' : 'terminal', `harbor-ai-provider-${role.provider}`);
      appendElement(metadata, 'span', `${role.provider === 'claude' ? 'Claude Code' : 'Codex CLI'} · ${role.kind === 'execute' && role.permissions?.write ? '需授权写入' : '只读'}`);
      appendElement(metadata, 'span', `v${role.version}`, 'harbor-role-version');
    }
    if (!roles.length) {
      const empty = appendElement(grid, 'div', '', 'harbor-ai-empty');
      appendIcon(empty, 'users');
      appendElement(empty, 'h3', roleFilter === 'personal' ? '暂无个人角色' : roleFilter === 'enabled' ? '当前项目暂无已启用角色' : '暂无匹配角色');
      appendElement(empty, 'p', roleFilter === 'enabled' ? '在项目授权中明确启用角色；全局登记不会自动授予项目权限。' : '复制一份预设，或创建自己的角色。');
      appendButton(empty, roleFilter === 'enabled' ? '当前项目授权' : '新建角色', roleFilter === 'enabled' ? showProjectAccess : () => createDraft(),
        { disabled: roleFilter === 'enabled' ? !getProjectPath() || Boolean(pendingAction) || Boolean(loadingError) : !canModify() });
    }
  }

  function renderDirectoryNavigation(parent) {
    const toolbar = appendElement(parent, 'div', '', 'harbor-team-toolbar');
    if (directory === 'roles') {
      const filters = appendElement(toolbar, 'nav', '', 'harbor-team-tabs');
      filters.setAttribute('aria-label', '角色类型筛选');
      for (const [identifier, label] of Object.entries(roleFilters)) {
        const button = appendButton(filters, label, () => {
          if (pendingAction || !canLeaveDraft()) return;
          roleFilter = identifier;
          roleEditorOpen = false;
          render(true);
        }, { disabled: Boolean(pendingAction) });
        button.className = 'harbor-team-tab';
        button.setAttribute('aria-pressed', String(roleFilter === identifier));
      }
    }
    const menu = directory === 'roles' ? appendElement(toolbar, 'details', '', 'harbor-team-capabilities') : toolbar;
    if (directory === 'roles') {
      const summary = appendElement(menu, 'summary', '', 'harbor-ai-link');
      summary.setAttribute('aria-label', '能力管理');
      appendIcon(summary, 'sliders-horizontal');
      appendElement(summary, 'span', '能力管理');
      appendIcon(summary, 'chevron-down');
    }
    const navigation = appendElement(menu, 'nav', '', directory === 'roles' ? 'harbor-team-capability-menu' : 'harbor-team-tabs harbor-directory-tabs');
    navigation.setAttribute('aria-label', 'AI 能力目录');
    for (const [identifier, label] of Object.entries(directoryLabels)) {
      const button = appendButton(navigation, label, () => selectEntry('', identifier), { disabled: Boolean(pendingAction) });
      button.className = directory === 'roles' ? 'harbor-ai-menu-item' : 'harbor-team-tab';
      button.setAttribute('data-team-directory', identifier);
      button.setAttribute('aria-pressed', String(directory === identifier));
    }
    const reload = appendButton(directory === 'roles' ? navigation : toolbar, pendingAction === 'load' ? '正在加载…' : '重新加载', () => {
      if (pendingAction || !canLeaveDraft()) return;
      draft = null; draftChanged = false; roleEditorOpen = false; initialize();
    }, { disabled: Boolean(pendingAction) || isExecutionLocked() });
    reload.className = directory === 'roles' ? 'harbor-ai-menu-item' : 'secondary-button';
  }

  function renderDirectory(parent) {
    const rolesDirectory = directory === 'roles';
    const split = rolesDirectory ? parent : appendElement(parent, 'div', '', 'review-split harbor-ai-directory');
    if (rolesDirectory) renderRoleCards(parent);
    else {
      const listPanel = appendPanel(split, directoryLabels[directory], '全局目录 · 登记不等于项目授权', directory === 'skills' ? 'book-open' : 'plug');
      const list = appendElement(listPanel, 'div', '', 'p-3 space-y-2');
      appendButton(list, directory === 'skills' ? '新建 Skill' : '登记 MCP 连接', () => createDraft(), { disabled: !canModify() });
      for (const entry of store[directory]) {
        const button = appendButton(list, '', () => selectEntry(entry.id), { disabled: Boolean(pendingAction) });
        button.className = 'work-entry w-full text-left rounded-lg bg-obsidian-850 text-sm';
        button.setAttribute('aria-current', String(selectedId === entry.id));
        appendElement(button, 'span', entry.name, 'block font-medium break-words');
        appendElement(button, 'span', [`v${entry.version}`, entry.preset ? '系统预设' : '个人定义', entry.enabled === false ? '已停用' : '已启用'].join(' · '), 'block text-xs text-slate-400');
      }
      if (!store[directory].length) appendElement(list, 'p', '目录为空，可先创建全局定义，再为项目单独授权。', 'empty-state text-sm text-slate-400');
    }
    const overlay = rolesDirectory ? appendElement(parent, 'div', '', 'harbor-role-overlay') : null;
    const closeEditor = () => {
      if (pendingAction || !canLeaveDraft()) return;
      roleEditorOpen = false;
      render(true);
    };
    if (overlay) {
      overlay.hidden = !roleEditorOpen;
      overlay.onclick = event => { if (event.target === overlay) closeEditor(); };
    }
    let detailTitle = draft?.name || '定义详情';
    if (rolesDirectory) detailTitle = draft?.preset ? `预设角色 · ${draft.name}` : draft?.version ? '编辑个人角色' : '新建角色';
    const detail = appendPanel(overlay || split, detailTitle, draft?.preset ? '系统预设只读，可复制为个人角色后编辑。' :
      draft?.version ? `当前 v${draft.version} · 保存生成新版本，不覆盖历史快照。` : '新定义 · 保存后才进入全局目录', 'sliders-horizontal');
    if (overlay) {
      detail.classList.add('harbor-role-editor');
      detail.setAttribute('role', 'dialog');
      detail.setAttribute('aria-modal', 'true');
      detail.setAttribute('aria-label', draft?.preset ? `预设角色 · ${draft.name}` : '角色编辑');
      detail.tabIndex = -1;
      const close = appendButton(detail.children[0], '', closeEditor, { disabled: Boolean(pendingAction) });
      close.className = 'harbor-ai-close';
      close.setAttribute('aria-label', '关闭角色编辑');
      appendIcon(close, 'x');
      overlay.onkeydown = event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeEditor();
          return;
        }
        if (event.key !== 'Tab') return;
        const controls = [...detail.querySelectorAll('button, input, select, textarea, summary')]
          .filter(control => !control.disabled && control.getClientRects().length);
        const first = controls[0] || detail;
        const last = controls.at(-1) || detail;
        if (event.shiftKey && [first, detail].includes(document.activeElement)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && [last, detail].includes(document.activeElement)) {
          event.preventDefault();
          first.focus();
        }
      };
    }
    if (!draft) {
      appendElement(detail, 'p', '选择一个条目查看，或创建新的全局定义。未选项目也可管理目录。', 'p-5 text-sm text-slate-400');
      return;
    }
    const form = appendElement(detail, 'form', '', 'harbor-ai-editor-form p-5 space-y-4');
    appendElement(form, 'p', `稳定标识：${draft.id}`, 'font-mono text-xs text-slate-400 break-all');
    const disabled = !canModify() || Boolean(draft.preset);
    if (directory === 'roles') renderRoleEditor(form, disabled);
    else if (directory === 'servers') renderServerEditor(form, disabled);
    else {
      appendField(form, 'Skill 名称', 'name', draft.name, { disabled, required: true, maximum: 100, onchange: value => setDraftValue('name', value) });
      appendField(form, 'Skill 指令正文', 'body', draft.body, { disabled, multiline: true, rows: 12, maximum: 30000,
        onchange: value => setDraftValue('body', value) });
      appendElement(form, 'p', '首批仅把经确认的正文注入角色，不自动执行附带脚本，也不扫描 IDE 技能目录。正文不能代替工具授权。', 'text-xs text-slate-400');
    }
    appendCheckbox(form, '启用此全局定义（不会自动对项目启用）', draft.enabled !== false, disabled,
      checked => setDraftValue('enabled', checked));
    if (draftError) appendElement(form, 'p', draftError, 'text-sm text-amber-300').setAttribute('role', 'alert');
    const status = appendElement(form, 'p', notice || (draftChanged ? '有未保存的全局修改；不会自动给项目授权。' : '仅对后续明确选择的新任务生效。'), 'text-xs text-slate-400');
    status.setAttribute('data-team-draft-status', '');
    status.setAttribute('role', 'status');
    const actions = appendElement(form, 'div', '', 'flex flex-wrap gap-2');
    if (!draft.preset) {
      const save = appendButton(actions, pendingAction === 'save-entry' ? '正在保存…' : '保存新版本', null, { primary: true, disabled });
      save.type = 'submit';
      if (directory === 'roles' && draft.enabled !== false && store.roles.some(role => role.id === draft.id)) appendButton(actions, '停用角色', () => {
        if (!canModify()) return;
        const tasks = typeof state !== 'undefined' ? state.tasks || [] : [];
        const referenced = tasks.filter(task => ['queued', 'cooling_down'].includes(task.status) &&
          (task.roleId === draft.id || task.teamPlan?.steps?.some(step => step.roleId === draft.id))).length;
        if (globalThis.window?.confirm(`停用「${draft.name}」？当前项目有 ${referenced} 个待执行任务引用它；不会自动替换这些任务，主进程会复核其他引用。`) === true) {
          saveEntry({ ...draft, enabled: false });
        }
      }, { disabled });
    }
    if (directory === 'roles') appendButton(actions, '复制为个人角色', () => createDraft(draft), { disabled: !canModify() });
    form.onsubmit = event => { event.preventDefault(); if (!disabled) return saveEntry(); };
    if (overlay && !overlay.hidden) queueMicrotask(() => detail.focus());
  }

  function render(force = false) {
    const root = document.getElementById('view-team');
    if (!root) return;
    const signature = JSON.stringify([initialized, loadingError, directory, roleFilter, roleEditorOpen, selectedId, store.revision, getProjectPath(), isExecutionLocked(), pendingAction, notice, draftError]);
    if (!force && root === renderedRoot && renderedSignature === signature) { syncProjectDialogLock(); refreshTaskFieldLock(); return; }
    renderedRoot = root;
    renderedSignature = signature;
    root.replaceChildren();
    const intro = appendElement(root, 'div', '', 'view-intro harbor-ai-title');
    const introduction = appendElement(intro, 'div');
    appendElement(introduction, 'h1', 'AI 团队');
    const actions = appendElement(intro, 'div', '', 'harbor-ai-actions');
    const access = appendButton(actions, '', showProjectAccess, { disabled: !initialized || Boolean(loadingError) || !getProjectPath() || Boolean(pendingAction) });
    appendIcon(access, 'shield-check');
    appendElement(access, 'span', '当前', 'harbor-ai-visually-hidden');
    appendElement(access, 'span', '项目授权');
    const create = appendButton(actions, '', () => {
      if (directory !== 'roles') selectEntry('', 'roles');
      if (directory === 'roles') createDraft();
    }, { primary: true, disabled: !canModify() });
    appendIcon(create, 'plus');
    appendElement(create, 'span', '新建角色');
    if (!getProjectPath()) appendElement(root, 'p', '未选择本地项目：可管理全局目录；项目授权入口暂不可用。', 'harbor-ai-notice');
    if (isExecutionLocked()) appendElement(root, 'p', '批次、后台执行或项目操作进行中：团队定义与授权仅可查看，结束后才能修改。', 'harbor-ai-notice harbor-ai-warning').setAttribute('role', 'status');
    if (!initialized || pendingAction === 'load') {
      const loading = appendElement(root, 'section', '正在加载本机团队目录…', 'work-panel p-5 text-sm text-slate-400');
      loading.setAttribute('aria-busy', 'true');
      return;
    }
    if (loadingError) appendElement(root, 'p', loadingError, 'harbor-ai-notice harbor-ai-warning').setAttribute('role', 'alert');
    if (notice && directory === 'roles' && !roleEditorOpen) appendElement(root, 'p', notice, 'harbor-ai-notice').setAttribute('role', 'status');
    renderDirectoryNavigation(root);
    if (directory === 'accounts') renderAccounts(root);
    else renderDirectory(root);
    syncProjectDialogLock();
    refreshTaskFieldLock();
    globalThis.window?.lucide?.createIcons({ attrs: { 'aria-hidden': 'true' } });
  }

  function syncProjectDialogLock() {
    if (!projectDialog) return;
    const locked = !canModify() || projectDialog.repoPath !== getProjectPath() || projectDialog.revision !== store.revision;
    projectDialog.fields.disabled = locked;
    projectDialog.save.disabled = locked;
    projectDialog.status.textContent = projectDialog.repoPath !== getProjectPath() ? '项目已切换，请关闭后为当前项目重新打开授权。' :
      projectDialog.revision !== store.revision ? '目录版本已更新，请关闭并重新核对授权。' :
        isExecutionLocked() ? '运行期间只读；结束后可修改。写入和命令授权仍由原生确认处理。' :
          projectDialog.message || (pendingAction === 'save-grant' ? '正在等待宿主确认并保存此项目授权…' : '所有能力均独立勾选；角色、执行器与账号选择不会隐式启用其他项。');
  }

  function showProjectAccess() {
    const repoPath = getProjectPath();
    if (!repoPath) { reportError(new Error('请先选择本地项目，再单独授权。')); return; }
    if (!initialized || loadingError || pendingAction) return;
    if (projectDialog) { projectDialog.dialog.focus(); return; }
    const revision = store.revision;
    const requestedGrant = buildProjectGrant(store.projects[repoPath] || {});
    const dialog = document.createElement('dialog');
    dialog.id = 'aiTeamProjectAccess';
    dialog.className = 'modal-surface harbor-ai-dialog harbor-ai-grants max-w-2xl m-auto';
    dialog.setAttribute('aria-label', '当前项目 AI 团队授权');
    const heading = appendElement(dialog, 'div', '', 'modal-heading');
    const title = appendElement(heading, 'div');
    appendElement(title, 'h2', '项目 AI 团队授权');
    appendElement(title, 'p', repoPath, 'break-all');
    const form = appendElement(dialog, 'form', '', 'harbor-ai-editor-form p-5 space-y-4 text-sm');
    appendElement(form, 'p', '以下勾选仅适用于此本地项目。新项目默认不启用角色、账号、Skill 或 MCP；连接测试不会改变授权。', 'harbor-ai-grant-note text-slate-400');
    const fields = appendElement(form, 'fieldset', '', 'harbor-ai-grant-fields space-y-4');
    const choicesByField = {
      roleIds: ['角色', store.roles.map(role => ({ value: role.id, label: `${role.name} · v${role.version}${role.enabled === false ? '（已停用）' : ''}` }))],
      providers: ['执行器', [{ value: 'codex', label: 'Codex CLI' }, { value: 'claude', label: 'Claude Code' }]],
      accountIds: ['账号来源', store.accounts.map(account => ({ value: account.id, label: `${account.name} · ${account.source} · ${account.provider}` }))],
      skillIds: ['Skills', store.skills.map(skill => ({ value: skill.id, label: `${skill.name} · v${skill.version}${skill.enabled === false ? '（已停用）' : ''}` }))],
      mcpTools: ['MCP 工具（按工具逐项授权）', getToolChoices()],
    };
    for (const [name, [label, choices]] of Object.entries(choicesByField)) {
      appendChecklist(fields, label, choices, requestedGrant[name], false, values => { requestedGrant[name] = values; });
    }
    appendPermissionFields(fields, requestedGrant.permissions, false, (name, value) => { requestedGrant.permissions[name] = value; });
    appendElement(form, 'p', '写入与命令范围扩大时，主进程将要求原生确认。有效权限由项目授权、角色申请和执行器能力共同限定；只读角色当前拒绝 MCP。', 'text-xs text-slate-400');
    const status = appendElement(form, 'p', '', 'text-xs text-slate-400');
    status.setAttribute('role', 'status');
    const actions = appendElement(form, 'div', '', 'flex flex-wrap justify-end gap-2');
    const close = appendButton(actions, '关闭', () => dialog.close());
    const save = appendButton(actions, '保存此项目授权', null, { primary: true });
    save.type = 'submit';
    const dialogState = { dialog, fields, save, status, repoPath, revision, message: '' };
    projectDialog = dialogState;
    dialog.oncancel = event => { if (pendingAction === 'save-grant') event.preventDefault(); };
    dialog.onclose = () => { if (projectDialog?.dialog === dialog) projectDialog = null; dialog.remove(); };
    form.onsubmit = async event => {
      event.preventDefault();
      if (!canModify() || getProjectPath() !== repoPath || revision !== store.revision || !dialog.open) { syncProjectDialogLock(); return; }
      try {
        const grant = buildProjectGrant(requestedGrant);
        dialogState.message = '';
        pendingAction = 'save-grant';
        close.disabled = true;
        render(true);
        const nextStore = await getBridge().saveTeamGrant(repoPath, grant, revision);
        if (nextStore?.canceled) { dialogState.message = '已取消原生确认，项目授权未变。'; return; }
        acceptStore(nextStore);
        dialog.close();
        notice = '项目授权已保存；只对之后通过宿主复核的运行生效。';
      } catch (error) { dialogState.message = reportError(error); }
      finally { pendingAction = ''; close.disabled = false; render(true); refreshTaskFields(); }
    };
    document.body.append(dialog);
    syncProjectDialogLock();
    dialog.showModal();
  }

  function isTaskModalVisible() {
    const modal = document.getElementById('newTaskModal');
    return Boolean(modal && !modal.hidden && !modal.classList.contains('hidden') && modal.getAttribute('aria-hidden') !== 'true');
  }

  function readSelection(config = {}, options = {}) {
    const explicitSelection = ['roleId', 'roleVersion', 'teamPlan'].some(key => Object.hasOwn(config, key));
    const scopedForm = options.useTaskFields === true || (taskFormSubmission && taskFormSubmission.repoPath === getProjectPath());
    if (!explicitSelection && scopedForm && taskFields?.repoPath === getProjectPath() && isTaskModalVisible()) {
      return { roleId: taskFields.role.value, teamPlan: taskFields.plan.value };
    }
    return { roleId: config.roleId || '', roleVersion: config.roleVersion, teamPlan: config.teamPlan };
  }

  function resolveRoleSelection(selection) {
    const role = store.roles.find(entry => entry.id === selection.roleId && entry.enabled !== false);
    if (!role) throw new Error('所选角色已停用或不可用，请重新选择。');
    if (selection.roleVersion != null && selection.roleVersion !== role.version) throw new Error('角色版本已变化，请核对新版本后重新选择。');
    return role;
  }

  // 在任务工厂填充全局默认值、调用 applyTaskSettings 之前调用，才能区分任务明确模型与路由结果。
  function resolveSelection(config = {}, options = {}) {
    const selection = readSelection(config, options);
    const plan = parseTeamPlan(selection.teamPlan);
    if (plan && selection.roleId) throw new Error('单角色与协作计划二选一，请清空其中一项。');
    if (plan) return { ...config, teamPlan: plan };
    if (!selection.roleId) return config;
    const role = resolveRoleSelection(selection);
    const provider = config.provider || role.provider;
    const model = config.model?.trim() || (provider === role.provider ? role.model || '' : '');
    return { ...config, provider, model, roleId: role.id, roleVersion: role.version };
  }

  function applyTask(task, config = task, options = {}) {
    const selection = readSelection(config, options);
    const plan = parseTeamPlan(selection.teamPlan);
    if (plan && selection.roleId) throw new Error('单角色与协作计划二选一，请清空其中一项。');
    if (plan) return { ...task, teamPlan: plan };
    if (!selection.roleId) return task;
    const role = resolveRoleSelection(selection);
    return { ...task, roleId: role.id, roleVersion: role.version };
  }

  function refreshTaskFieldLock() {
    if (!taskFields) return;
    taskFields.fields.disabled = !canModify() || !getProjectPath();
  }

  function refreshTaskFields() {
    if (!taskFields) return;
    const repoPath = getProjectPath();
    if (taskFields.repoPath !== repoPath) {
      taskFields.role.value = '';
      taskFields.plan.value = '';
      taskFields.originalProvider = null;
    }
    taskFields.repoPath = repoPath;
    const previous = taskFields.role.value;
    const granted = store.projects[repoPath]?.roleIds || [];
    taskFields.role.replaceChildren();
    const empty = appendElement(taskFields.role, 'option', '不选择角色 · 沿用快速任务');
    empty.value = '';
    for (const role of store.roles) {
      const available = role.enabled !== false && granted.includes(role.id);
      const option = appendElement(taskFields.role, 'option', `${role.name} · v${role.version}${available ? '' : role.enabled === false ? '（已停用）' : '（项目未授权）'}`);
      option.value = role.id;
      option.disabled = !available;
    }
    taskFields.role.value = store.roles.some(role => role.id === previous) ? previous : '';
    refreshTaskFieldLock();
    updateTaskSelectionHint();
  }

  function updateTaskSelectionHint() {
    if (!taskFields) return;
    const role = store.roles.find(entry => entry.id === taskFields.role.value);
    if (!role) {
      taskFields.hint.textContent = '角色与团队计划均可留空。只在本表单提交时读取选择，不影响对话、批量或需求来源的任务。';
      return;
    }
    const grant = store.projects[getProjectPath()];
    const missing = [!grant?.roleIds?.includes(role.id) && '角色', !grant?.providers?.includes(role.provider) && '执行器',
      !grant?.accountIds?.includes(role.accountId) && '账号来源', role.enabled === false && '已停用角色',
      role.permissions.read && !grant?.permissions?.read && '读取权限', role.permissions.write && !grant?.permissions?.write && '写入权限',
      role.permissions.commands?.some(command => !grant?.permissions?.commands?.includes(command)) && '命令权限',
      role.skillIds?.some(identifier => !grant?.skillIds?.includes(identifier)) && 'Skills',
      role.mcpTools?.some(identifier => !grant?.mcpTools?.includes(identifier)) && 'MCP 工具'].filter(Boolean);
    taskFields.hint.textContent = [`${role.name}（${role.id}）· v${role.version} · ${kindLabels[role.kind]} · ${role.provider} / ${role.model || '项目路由或 CLI 默认模型'}`,
      `输入：${role.input || '未指定'}；输出：${role.output || '未指定'}`,
      `申请：读${role.permissions.read ? '允许' : '不允许'} / 写${role.permissions.write ? '允许' : '不允许'} / 命令 ${(role.permissions.commands || []).length} 项`,
      missing.length ? `待补项目授权：${missing.join('、')}。最终范围由主进程核定。` : '此处是申请范围，不是运行许可；实际权限以主进程快照为准。'].join('\n');
  }

  function bindTaskFields() {
    const form = document.getElementById('newTaskForm');
    if (!form || document.getElementById('aiTeamTaskFields')) return;
    const fields = document.createElement('fieldset');
    fields.id = 'aiTeamTaskFields';
    fields.className = 'space-y-3.5';
    appendElement(fields, 'legend', 'AI 团队（可选）', 'font-semibold text-sm');
    const role = appendSelect(fields, '执行角色', 'roleId', '', [], false, value => {
      const selectedRole = store.roles.find(entry => entry.id === value);
      const providerControl = form.elements.provider;
      if (selectedRole && providerControl) {
        taskFields.originalProvider ??= providerControl.value;
        taskFields.roleProvider = selectedRole.provider;
        providerControl.value = selectedRole.provider;
      } else if (providerControl && taskFields.originalProvider != null) {
        if (providerControl.value === taskFields.roleProvider) providerControl.value = taskFields.originalProvider;
        taskFields.originalProvider = null;
      }
      updateTaskSelectionHint();
    });
    const hint = appendElement(fields, 'p', '', 'text-xs text-slate-400 whitespace-pre-wrap break-words');
    hint.setAttribute('role', 'status');
    const advanced = appendElement(fields, 'details', '', 'space-y-3');
    appendElement(advanced, 'summary', '高级：并行协作计划（JSON，可留空）', 'cursor-pointer text-sm');
    const plan = appendField(advanced, '角色步骤与依赖', 'teamPlan', '', { multiline: true, mono: true, rows: 7,
      placeholder: '可填步骤数组，或 {"steps":[...]}；留空不会启用协作。', onchange: () => plan.setCustomValidity('') });
    appendElement(advanced, 'p', '每步仅填写 stepId、roleId、title、prompt、dependsOn[]。无依赖步骤可并行；依赖、环路、角色版本与展开由宿主最终校验。不会在此执行。', 'text-xs text-slate-400');
    appendButton(advanced, '填入并行 JSON 示例', () => {
      if (fields.disabled || (plan.value.trim() && globalThis.window?.confirm('用示例替换当前协作计划草稿？') !== true)) return;
      const available = store.roles.filter(entry => entry.enabled !== false && store.projects[getProjectPath()]?.roleIds?.includes(entry.id));
      plan.value = JSON.stringify({ steps: [
        { stepId: 'api', roleId: available[0]?.id || 'select-role-id', title: '接口实现', prompt: '在独立工作区实现接口并保存可交接的产物。', dependsOn: [] },
        { stepId: 'interface', roleId: available[1]?.id || available[0]?.id || 'select-role-id', title: '界面实现', prompt: '在独立工作区实现界面并保存可交接的产物。', dependsOn: [] },
      ] }, null, 2);
      plan.setCustomValidity('');
      hint.textContent = '示例仅填入草稿；请核对角色、指令和项目授权，不会自动运行。使用协作计划时请取消单角色选择。';
    });
    appendButton(fields, '查看当前项目授权', showProjectAccess, { disabled: !getProjectPath() });
    form.insertBefore(fields, form.lastElementChild);
    taskFields = { form, fields, role, plan, hint, repoPath: '' };
    form.addEventListener('submit', event => {
      if (!isTaskModalVisible()) return;
      try {
        const selection = readSelection({}, { useTaskFields: true });
        resolveSelection({}, { useTaskFields: true });
        if ((selection.roleId || selection.teamPlan?.trim()) && !canModify()) throw new Error('当前团队配置只读，请等待项目操作结束。');
        if (selection.roleId && !store.projects[getProjectPath()]?.roleIds?.includes(selection.roleId)) throw new Error('所选角色尚未获得当前项目授权。');
        taskFormSubmission = { repoPath: getProjectPath() };
        queueMicrotask(() => { taskFormSubmission = null; });
      } catch (error) {
        event.preventDefault();
        event.stopImmediatePropagation();
        hint.textContent = reportError(error);
      }
    }, true);
    form.addEventListener('reset', () => {
      taskFields.originalProvider = null;
      queueMicrotask(updateTaskSelectionHint);
    });
    document.addEventListener('nightshift:project-changed', () => { refreshTaskFields(); render(); });
    const modal = document.getElementById('newTaskModal');
    if (modal && typeof MutationObserver !== 'undefined') new MutationObserver(refreshTaskFields).observe(modal, { attributes: true, attributeFilter: ['class', 'hidden'] });
    refreshTaskFields();
  }

  function renderTaskEvidence(task, container) {
    const snapshot = task.roleSnapshot;
    const handoffs = Array.isArray(task.handoffs) ? task.handoffs : [];
    if (!snapshot && !task.collaborationId && !handoffs.length) return null;
    container.querySelector('[data-team-evidence]')?.remove();
    const details = appendElement(container, 'details', '', 'p-3 space-y-2 text-xs');
    details.setAttribute('data-team-evidence', '');
    appendElement(details, 'summary', '角色、实际权限与协作交接', 'cursor-pointer font-semibold');
    appendElement(details, 'p', '只读运行证据 · 来自主进程快照，不根据当前全局角色补造历史权限。', 'text-slate-400');
    if (snapshot) {
      const recordedRole = snapshot.role || snapshot;
      const accountId = snapshot.account?.id || snapshot.accountId;
      const metadata = [recordedRole.name || recordedRole.roleName || recordedRole.roleId || recordedRole.id || '角色',
        `v${recordedRole.roleVersion ?? recordedRole.version ?? '未记录'}`, snapshot.provider, snapshot.model,
        accountId && `账号引用 ${accountId}`, snapshot.grantVersion != null && `项目授权 v${snapshot.grantVersion}`];
      appendElement(details, 'p', safeText(metadata.filter(Boolean).join(' · ')), 'break-words');
      const permissions = snapshot.effectivePermissions || snapshot.permissions || snapshot.policy?.permissions;
      const permissionLabel = name => !permissions || !Object.hasOwn(permissions, name) ? '未记录' : permissions[name] === true ? '允许' : '不允许';
      const commands = Array.isArray(permissions?.commands) ? permissions.commands : null;
      appendElement(details, 'p', `实际权限：读取 ${permissionLabel('read')} / 写入 ${permissionLabel('write')} / 命令 ${commands ? `${commands.length} 项` : '未记录'}`);
      if (commands?.length) appendElement(details, 'p', safeText(commands.join(' · ')), 'font-mono whitespace-pre-wrap break-words');
      const tools = snapshot.mcpTools || snapshot.servers?.flatMap(server => (server.tools || []).map(tool => `${server.id}:${tool.name} · v${server.version}`));
      for (const [label, values] of [['Skills', snapshot.skills || snapshot.skillIds], ['MCP 工具', tools]]) {
        if (!Array.isArray(values)) continue;
        const references = values.map(value => typeof value === 'string' ? value : [value.id || value.skillId || value.serverId, value.toolName || value.name, value.version != null && `v${value.version}`].filter(Boolean).join(' / '));
        appendElement(details, 'p', safeText(`${label}：${references.length ? references.join(' · ') : '无'}`), 'break-words');
      }
    } else appendElement(details, 'p', '尚无角色权限快照；不能把配置申请范围视为实际权限。', 'text-slate-400');
    if (task.collaborationId) appendElement(details, 'p', safeText(`协作运行：${task.collaborationId}`), 'font-mono break-words');
    for (const handoff of handoffs) {
      const row = appendElement(details, 'div', '', 'border border-slate-800 rounded-lg p-2 space-y-1 break-words');
      const source = handoff.sourceTaskId || handoff.sourceStepId || handoff.fromStepId || handoff.from || '来源未记录';
      const target = handoff.targetTaskId || handoff.targetStepId || handoff.toStepId || handoff.to || '目标未记录';
      appendElement(row, 'p', safeText(`${source} → ${target} · ${handoff.state || handoff.status || '状态未记录'}`));
      appendElement(row, 'p', safeText([handoff.id || handoff.handoffId, handoff.sourceRunId, handoff.reason || handoff.failureReason].filter(Boolean).join(' · ')), 'text-slate-400');
      const artifacts = handoff.artifactRefs || handoff.artifacts || (handoff.artifactId ? [handoff.artifactId] : handoff.artifactRef ? [handoff.artifactRef] : []);
      if (Array.isArray(artifacts)) for (const artifact of artifacts) {
        const reference = typeof artifact === 'string' ? artifact : artifact.id || artifact.path || artifact.ref || artifact.title;
        if (reference) appendElement(row, 'p', safeText(`产物引用：${reference}`), 'font-mono');
      }
    }
    return details;
  }

  function getRoles(kind) {
    const authorized = store.projects[getProjectPath()]?.roleIds || [];
    return structuredClone(store.roles.filter(role => role.enabled !== false && authorized.includes(role.id) && (!kind || role.kind === kind)));
  }

  return { initialize, render, showProjectAccess, bindTaskFields, applyTask, resolveSelection, renderTaskEvidence, getRoles,
    buildRoleEntry, buildSkillEntry, buildServerEntry, buildProjectGrant, parseTeamPlan };
})();

if (typeof module !== 'undefined') module.exports = aiTeam;
