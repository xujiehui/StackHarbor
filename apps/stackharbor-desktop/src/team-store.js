'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { createSpecialistPresets } = require('./team-presets');

const STORE_NAME = 'ai-team.json';
const MAX_STORE_BYTES = 8 * 1024 * 1024;
const MAX_HISTORY_ENTRIES = 4096;
const MAX_CATALOG_ENTRIES = 256;
const MAX_ROLE_ENTRIES = MAX_CATALOG_ENTRIES + createSpecialistPresets().length;
const PROVIDERS = ['codex', 'claude'];
const ENTRY_KINDS = ['roles', 'skills', 'servers'];
const SCOPE_BINDINGS = ['project', 'projectId', 'project_id', 'projectPath', 'repoId', 'repoPath', 'repository', 'repositoryId',
  'repositoryPath', 'workspaceId', 'url', 'urls', 'cwd', 'root', 'rootPath', 'workdir', 'directory'];
const UNSAFE_KEYS = /^(?:__proto__|prototype|constructor|token|auth|cookie|.*(?:secret|password|credential|authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|budget|cost|billing|price).*)$/i;
const ACCOUNT_DEFINITIONS = [
  { id: 'codex-cli', provider: 'codex', source: 'cli', name: 'Codex CLI' },
  { id: 'claude-cli', provider: 'claude', source: 'cli', name: 'Claude Code CLI' },
  { id: 'codex-stored', provider: 'codex', source: 'stored', name: 'Codex safeStorage reference' },
  { id: 'claude-stored', provider: 'claude', source: 'stored', name: 'Claude safeStorage reference' },
];

function fail(code, message, field, details = {}) {
  const error = new Error(message);
  error.code = code;
  if (field) error.field = field;
  Object.assign(error, details);
  throw error;
}

function requireCondition(condition, field, message = 'Invalid team configuration.') {
  if (!condition) fail('TEAM_INVALID_INPUT', message, field);
}

function validateRecord(value, field, allowedKeys, requiredKeys = allowedKeys, referenceMap = false) {
  requireCondition(value !== null && typeof value === 'object' && !Array.isArray(value), field);
  const prototype = Object.getPrototypeOf(value);
  requireCondition(prototype === Object.prototype || prototype === null, field);
  for (const key of Reflect.ownKeys(value)) {
    const safeKey = typeof key === 'string' && !['__proto__', 'prototype', 'constructor'].includes(key) &&
      (referenceMap || !UNSAFE_KEYS.test(key));
    requireCondition(safeKey && (!allowedKeys || allowedKeys.includes(key)), field,
      'Unknown, sensitive, or unsupported configuration field.');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    requireCondition(descriptor.enumerable && Object.hasOwn(descriptor, 'value'), field, 'Configuration must contain plain data.');
  }
  for (const key of requiredKeys || []) requireCondition(Object.hasOwn(value, key), `${field}.${key}`, 'Required field is missing.');
  return value;
}

function validateText(value, field, maximum = 65536, allowEmpty = true) {
  requireCondition(typeof value === 'string' && value.length <= maximum && !value.includes('\0') &&
    (allowEmpty || value.trim().length > 0), field);
  return value;
}

function validateIdentifier(value, field) {
  requireCondition(typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(value) &&
    !['constructor', 'prototype'].includes(value), field, 'Invalid identifier.');
  return value;
}

function validateVersion(value, field, allowZero = false) {
  requireCondition(Number.isSafeInteger(value) && value >= (allowZero ? 0 : 1) && value < Number.MAX_SAFE_INTEGER, field,
    'Invalid configuration version.');
  return value;
}

function validateBoolean(value, field) {
  requireCondition(typeof value === 'boolean', field);
  return value;
}

function validateProvider(value, field) {
  requireCondition(PROVIDERS.includes(value), field, 'Unsupported provider.');
  return value;
}

function validateModel(value, field) {
  requireCondition(typeof value === 'string' && (value === '' || /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,199}$/.test(value)), field,
    'Invalid model identifier.');
  return value;
}

function validateArray(value, field, validateItem, maximum = 256) {
  requireCondition(Array.isArray(value) && value.length <= maximum, field);
  // Sparse arrays, accessors, and extra properties are not JSON configuration.
  requireCondition(Reflect.ownKeys(value).length === value.length + 1, field);
  return Array.from({ length: value.length }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    requireCondition(descriptor && Object.hasOwn(descriptor, 'value') && descriptor.enumerable, field);
    return validateItem(descriptor.value, `${field}[${index}]`);
  });
}

function validateUniqueList(value, field, validateItem = validateIdentifier) {
  const result = validateArray(value, field, validateItem);
  requireCondition(new Set(result).size === result.length, field, 'Duplicate capability reference.');
  return result;
}

function validatePermissions(value, field) {
  validateRecord(value, field, ['read', 'write', 'commands']);
  return {
    read: validateBoolean(value.read, `${field}.read`),
    write: validateBoolean(value.write, `${field}.write`),
    commands: validateUniqueList(value.commands, `${field}.commands`, (command, commandField) => {
      validateText(command, commandField, 4096, false);
      requireCondition(!/[\r\n]/.test(command), commandField, 'Commands must be exact, single-line command strings.');
      return command;
    }),
  };
}

function parseToolKey(value, field) {
  requireCondition(typeof value === 'string' && value.split(':').length === 2, field, 'Expected serverId:toolName.');
  const [serverId, toolName] = value.split(':');
  validateIdentifier(serverId, field);
  requireCondition(/^[a-zA-Z_][a-zA-Z0-9_.-]{0,127}$/.test(toolName) && !UNSAFE_KEYS.test(toolName), field, 'Invalid tool name.');
  return { serverId, toolName };
}

function validateToolKey(value, field) {
  parseToolKey(value, field);
  return value;
}

function validateJson(value, field, depth = 0, counter = { nodes: 0 }) {
  requireCondition(depth <= 24 && ++counter.nodes <= 8192, field, 'JSON configuration is too complex.');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') return validateText(value, field);
  if (typeof value === 'number') {
    requireCondition(Number.isFinite(value), field);
    return value;
  }
  if (Array.isArray(value)) return validateArray(value, field,
    (item, itemField) => validateJson(item, itemField, depth + 1, counter), 1024);
  validateRecord(value, field, null, []);
  const result = {};
  for (const key of Object.keys(value)) {
    validateText(key, field, 256, false);
    result[key] = validateJson(value[key], `${field}.${key}`, depth + 1, counter);
  }
  return result;
}

function validateRole(value, field = 'role', persisted = false) {
  const required = ['id', 'kind', 'name', 'instructions', 'input', 'output', 'provider', 'model', 'permissions', 'skillIds', 'mcpTools', 'accountId', 'enabled'];
  validateRecord(value, field, [...required, 'version', 'preset'], persisted ? [...required, 'version', 'preset'] : required);
  if (Object.hasOwn(value, 'version')) validateVersion(value.version, `${field}.version`);
  if (Object.hasOwn(value, 'preset')) validateBoolean(value.preset, `${field}.preset`);
  const role = {
    id: validateIdentifier(value.id, `${field}.id`),
    version: value.version || 1,
    kind: value.kind,
    name: validateText(value.name, `${field}.name`, 200, false),
    instructions: validateText(value.instructions, `${field}.instructions`),
    input: validateText(value.input, `${field}.input`, 16384),
    output: validateText(value.output, `${field}.output`, 16384),
    provider: validateProvider(value.provider, `${field}.provider`),
    model: validateModel(value.model, `${field}.model`),
    permissions: validatePermissions(value.permissions, `${field}.permissions`),
    skillIds: validateUniqueList(value.skillIds, `${field}.skillIds`),
    mcpTools: validateUniqueList(value.mcpTools, `${field}.mcpTools`, validateToolKey),
    accountId: validateIdentifier(value.accountId, `${field}.accountId`),
    enabled: validateBoolean(value.enabled, `${field}.enabled`),
    preset: persisted ? value.preset : false,
  };
  requireCondition(['plan', 'execute', 'review'].includes(role.kind), `${field}.kind`);
  const account = ACCOUNT_DEFINITIONS.find(candidate => candidate.id === role.accountId);
  requireCondition(account?.provider === role.provider, `${field}.accountId`, 'Role account must match its provider.');
  requireCondition(role.kind === 'execute' || !role.permissions.write, `${field}.permissions`, 'Read-only roles cannot request writes.');
  requireCondition(!isReadOnlyRole(role) || role.permissions.commands.length === 0, `${field}.permissions.commands`,
    'Read-only roles cannot request shell commands.');
  return role;
}

function validateSkill(value, field = 'skill', persisted = false) {
  const required = ['id', 'name', 'body', 'enabled'];
  validateRecord(value, field, [...required, 'version'], persisted ? [...required, 'version'] : required);
  if (Object.hasOwn(value, 'version')) validateVersion(value.version, `${field}.version`);
  return { id: validateIdentifier(value.id, `${field}.id`), version: value.version || 1,
    name: validateText(value.name, `${field}.name`, 200, false), body: validateText(value.body, `${field}.body`),
    enabled: validateBoolean(value.enabled, `${field}.enabled`) };
}

function validateServer(value, field = 'server', persisted = false) {
  const required = ['id', 'name', 'url', 'tools', 'enabled'];
  validateRecord(value, field, [...required, 'version'], persisted ? [...required, 'version'] : required);
  validateIdentifier(value.id, `${field}.id`);
  if (Object.hasOwn(value, 'version')) validateVersion(value.version, `${field}.version`);
  validateText(value.url, `${field}.url`, 4096, false);
  let endpoint;
  try { endpoint = new URL(value.url); } catch { fail('TEAM_INVALID_INPUT', 'Invalid MCP endpoint.', `${field}.url`); }
  const loopback = endpoint.hostname === 'localhost' || endpoint.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(endpoint.hostname);
  requireCondition(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && loopback), `${field}.url`,
    'MCP requires HTTPS or loopback HTTP JSON-RPC.');
  requireCondition(/^https?:\/\//i.test(value.url) && !endpoint.username && !endpoint.password && !endpoint.hash && !/[\s\\]/.test(value.url), `${field}.url`,
    'MCP endpoints cannot contain credentials, fragments, or whitespace.');
  for (const key of endpoint.searchParams.keys()) requireCondition(!UNSAFE_KEYS.test(key) && !/^(token|key|auth)$/i.test(key), `${field}.url`,
    'MCP endpoint credentials are not supported.');
  const tools = validateArray(value.tools, `${field}.tools`, (tool, toolField) => {
    validateRecord(tool, toolField, ['name', 'description', 'inputSchema', 'readOnly', 'bindings', 'projectRepoPath'],
      ['name', 'description', 'inputSchema', 'readOnly', 'bindings']);
    if (tool.projectRepoPath !== undefined) validateStoredRepoPath(tool.projectRepoPath, `${toolField}.projectRepoPath`);
    validateText(tool.name, `${toolField}.name`, 128, false);
    parseToolKey(`${value.id}:${tool.name}`, `${toolField}.name`);
    validateRecord(tool.inputSchema, `${toolField}.inputSchema`, null, []);
    const inputSchema = validateJson(tool.inputSchema, `${toolField}.inputSchema`);
    requireCondition(inputSchema.type === undefined || inputSchema.type === 'object', `${toolField}.inputSchema`,
      'MCP input schema must describe an object.');
    if (Object.hasOwn(inputSchema, 'properties')) {
      validateRecord(inputSchema.properties, `${toolField}.inputSchema.properties`, null, []);
      for (const schema of Object.values(inputSchema.properties)) requireCondition(typeof schema === 'boolean' ||
        schema !== null && typeof schema === 'object' && !Array.isArray(schema), `${toolField}.inputSchema.properties`);
    }
    if (Object.hasOwn(inputSchema, 'required')) validateUniqueList(inputSchema.required, `${toolField}.inputSchema.required`,
      (name, nameField) => validateText(name, nameField, 256, false));
    if (Object.hasOwn(inputSchema, 'additionalProperties')) requireCondition(typeof inputSchema.additionalProperties === 'boolean' ||
      inputSchema.additionalProperties !== null && typeof inputSchema.additionalProperties === 'object' &&
      !Array.isArray(inputSchema.additionalProperties), `${toolField}.inputSchema.additionalProperties`);
    validateRecord(tool.bindings, `${toolField}.bindings`, null, []);
    const bindings = validateJson(tool.bindings, `${toolField}.bindings`);
    if (inputSchema.additionalProperties === false) {
      for (const binding of Object.keys(bindings)) requireCondition(Object.hasOwn(inputSchema.properties || {}, binding), `${toolField}.bindings`,
        'Fixed bindings must be accepted by the tool input schema.');
    }
    return { name: tool.name, description: validateText(tool.description, `${toolField}.description`, 16384), inputSchema,
      readOnly: validateBoolean(tool.readOnly, `${toolField}.readOnly`), bindings,
      ...(tool.projectRepoPath ? { projectRepoPath: tool.projectRepoPath } : {}) };
  });
  requireCondition(new Set(tools.map(tool => tool.name)).size === tools.length, `${field}.tools`, 'Duplicate tool name.');
  return { id: validateIdentifier(value.id, `${field}.id`), version: value.version || 1,
    name: validateText(value.name, `${field}.name`, 200, false), url: value.url, tools,
    enabled: validateBoolean(value.enabled, `${field}.enabled`) };
}

function validateGrant(value, field = 'grant', persisted = false) {
  const required = ['roleIds', 'providers', 'accountIds', 'skillIds', 'mcpTools', 'permissions'];
  validateRecord(value, field, [...required, 'version'], persisted ? [...required, 'version'] : required);
  if (Object.hasOwn(value, 'version')) validateVersion(value.version, `${field}.version`);
  const grant = { version: value.version || 1,
    roleIds: validateUniqueList(value.roleIds, `${field}.roleIds`),
    providers: validateUniqueList(value.providers, `${field}.providers`, validateProvider),
    accountIds: validateUniqueList(value.accountIds, `${field}.accountIds`),
    skillIds: validateUniqueList(value.skillIds, `${field}.skillIds`),
    mcpTools: validateUniqueList(value.mcpTools, `${field}.mcpTools`, validateToolKey),
    permissions: validatePermissions(value.permissions, `${field}.permissions`) };
  requireCondition(grant.accountIds.every(accountId => ACCOUNT_DEFINITIONS.some(account => account.id === accountId)), `${field}.accountIds`,
    'Unknown account reference.');
  return grant;
}

function createOriginalPresets() {
  return [
    ['planner', 'plan', 'Planner', 'Plan the requested work. Do not modify project files or run commands.', false],
    ['developer', 'execute', 'Developer', 'Implement only the approved work within the granted project capabilities.', true],
    ['reviewer', 'review', 'Reviewer', 'Review the supplied changes and report findings. Do not modify project files or run commands.', false],
  ].map(([identifier, kind, name, instructions, write]) => ({ id: identifier, version: 1, kind, name, instructions,
    input: 'Host-provided task and explicitly authorized project context.', output: 'A concise report with evidence and remaining limitations.',
    provider: 'codex', model: '', permissions: { read: true, write, commands: [] }, skillIds: [], mcpTools: [],
    accountId: 'codex-cli', enabled: true, preset: true }));
}

function createRolePins(role) {
  return { roleId: role.id, roleVersion: role.version, skills: {}, servers: {} };
}

function createInitialDocument() {
  const roles = [...createOriginalPresets(), ...createSpecialistPresets()];
  return { version: 1, revision: 0, roles, skills: [], servers: [], accounts: structuredClone(ACCOUNT_DEFINITIONS), projects: {},
    history: { roles: [], skills: [], servers: [] },
    rolePins: roles.map(createRolePins), projectPins: {} };
}

function addMissingSpecialistPresets(document) {
  // Upgrade in memory. A saved custom role with the same ID still owns its references and permissions.
  const existingIds = new Set(document.roles.map(role => role.id));
  for (const preset of createSpecialistPresets()) {
    if (existingIds.has(preset.id)) continue;
    document.roles.push(preset);
    document.rolePins.push(createRolePins(preset));
  }
}

function publicDocument(document) {
  const { version, revision, roles, skills, servers, accounts, projects } = document;
  return structuredClone({ version, revision, roles, skills, servers, accounts, projects });
}

function findEntryVersion(document, kind, identifier, version) {
  return document[kind].find(entry => entry.id === identifier && entry.version === version) ||
    document.history[kind].find(entry => entry.id === identifier && entry.version === version);
}

function requireReference(condition, field) {
  if (!condition) fail('TEAM_REFERENCE_INVALID', 'A referenced role or capability does not exist.', field);
}

function captureCapabilityPins(document, skillIds, toolKeys) {
  const pins = { skills: {}, servers: {} };
  for (const skillId of skillIds) {
    const skill = document.skills.find(candidate => candidate.id === skillId);
    requireReference(skill, 'skillIds');
    pins.skills[skillId] = skill.version;
  }
  for (const toolKey of toolKeys) {
    const { serverId, toolName } = parseToolKey(toolKey, 'mcpTools');
    const server = document.servers.find(candidate => candidate.id === serverId);
    requireReference(server?.tools.some(tool => tool.name === toolName), 'mcpTools');
    pins.servers[serverId] = server.version;
  }
  return pins;
}

function validatePins(document, value, skillIds, toolKeys, field) {
  validateRecord(value, field, ['skills', 'servers']);
  const serverIds = [...new Set(toolKeys.map(toolKey => parseToolKey(toolKey, field).serverId))];
  for (const [kind, identifiers] of [['skills', skillIds], ['servers', serverIds]]) {
    validateRecord(value[kind], `${field}.${kind}`, identifiers, identifiers, true);
    for (const identifier of identifiers) {
      const version = validateVersion(value[kind][identifier], `${field}.${kind}`);
      requireReference(findEntryVersion(document, kind, identifier, version), field);
    }
  }
  for (const toolKey of toolKeys) {
    const { serverId, toolName } = parseToolKey(toolKey, field);
    requireReference(findEntryVersion(document, 'servers', serverId, value.servers[serverId]).tools.some(tool => tool.name === toolName), field);
  }
}

function validateStoredRepoPath(repoPath, field) {
  requireCondition(typeof repoPath === 'string' && repoPath.length <= 8192 && path.isAbsolute(repoPath) &&
    path.resolve(repoPath) === repoPath && repoPath !== path.parse(repoPath).root && !/[\0\r\n]/.test(repoPath), field,
    'Project paths must be canonical absolute directory paths.');
  return repoPath;
}

function validateDocument(document) {
  validateRecord(document, 'team', ['version', 'revision', 'roles', 'skills', 'servers', 'accounts', 'projects', 'history', 'rolePins', 'projectPins']);
  requireCondition(document.version === 1, 'version', 'Unsupported team schema version.');
  validateVersion(document.revision, 'revision', true);
  validateRecord(document.history, 'history', ENTRY_KINDS);
  const validators = { roles: validateRole, skills: validateSkill, servers: validateServer };
  for (const kind of ENTRY_KINDS) {
    const current = validateArray(document[kind], kind, (entry, field) => validators[kind](entry, field, true),
      kind === 'roles' ? MAX_ROLE_ENTRIES : MAX_CATALOG_ENTRIES);
    const history = validateArray(document.history[kind], `history.${kind}`, (entry, field) => validators[kind](entry, field, true), MAX_HISTORY_ENTRIES);
    requireCondition(new Set(current.map(entry => entry.id)).size === current.length, kind, 'Duplicate entry identifier.');
    const revisions = new Map();
    for (const entry of [...history, ...current]) {
      const latest = current.find(candidate => candidate.id === entry.id);
      requireCondition(latest && entry.version <= latest.version, kind, 'Orphaned configuration history.');
      if (!revisions.has(entry.id)) revisions.set(entry.id, new Set());
      requireCondition(!revisions.get(entry.id).has(entry.version), kind, 'Duplicate configuration version.');
      revisions.get(entry.id).add(entry.version);
    }
    for (const entry of current) requireCondition(revisions.get(entry.id).size === entry.version, kind, 'Incomplete configuration history.');
  }
  const originalPresets = createOriginalPresets();
  const specialistPresets = createSpecialistPresets();
  const presets = [...originalPresets, ...specialistPresets];
  for (const preset of originalPresets) requireCondition(isDeepStrictEqual(document.roles.find(role => role.id === preset.id), preset), 'roles',
    'Built-in roles cannot be modified. Copy the role to a new identifier.');
  const presetsById = new Map(presets.map(preset => [preset.id, preset]));
  let specialistPresetCount = 0;
  for (const role of document.roles) {
    if (!role.preset) continue;
    requireCondition(isDeepStrictEqual(presetsById.get(role.id), role), 'roles', 'Invalid preset role.');
    if (role.id.startsWith('preset-')) specialistPresetCount++;
  }
  requireCondition(document.history.roles.every(role => !role.preset), 'roles', 'Preset roles cannot have edit history.');
  requireCondition(document.roles.length - specialistPresetCount <= MAX_CATALOG_ENTRIES, 'roles', 'Role catalog is full.');
  validateArray(document.accounts, 'accounts', account => {
    validateRecord(account, 'account', ['id', 'provider', 'source', 'name']);
    return account;
  });
  requireCondition(isDeepStrictEqual(document.accounts, ACCOUNT_DEFINITIONS), 'accounts', 'Only known account references are supported.');
  const allRoles = [...document.roles, ...document.history.roles];
  const rolePins = validateArray(document.rolePins, 'rolePins', (pins, field) => {
    validateRecord(pins, field, ['roleId', 'roleVersion', 'skills', 'servers']);
    validateIdentifier(pins.roleId, field);
    validateVersion(pins.roleVersion, field);
    const role = findEntryVersion(document, 'roles', pins.roleId, pins.roleVersion);
    requireReference(role, field);
    validatePins(document, { skills: pins.skills, servers: pins.servers }, role.skillIds, role.mcpTools, field);
    return `${pins.roleId}@${pins.roleVersion}`;
  }, MAX_HISTORY_ENTRIES + MAX_ROLE_ENTRIES);
  requireCondition(rolePins.length === allRoles.length && new Set(rolePins).size === rolePins.length, 'rolePins', 'Invalid role version bindings.');
  validateRecord(document.projects, 'projects', null, [], true);
  const repoPaths = Object.keys(document.projects);
  requireCondition(repoPaths.length <= 1024, 'projects');
  validateRecord(document.projectPins, 'projectPins', repoPaths, repoPaths, true);
  for (const repoPath of repoPaths) {
    validateStoredRepoPath(repoPath, 'projects');
    const grant = validateGrant(document.projects[repoPath], 'grant', true);
    requireReference(grant.roleIds.every(roleId => document.roles.some(role => role.id === roleId)), 'grant.roleIds');
    validatePins(document, document.projectPins[repoPath], grant.skillIds, grant.mcpTools, 'projectPins');
  }
  return document;
}

function sameIdentity(first, second) {
  return first && second && first.dev === second.dev && first.ino === second.ino;
}

function sameFileState(first, second) {
  return sameIdentity(first, second) && first.size === second.size && first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs;
}

function requireSafeOwner(stats, field) {
  if (typeof process.getuid === 'function') requireCondition(stats.uid === process.getuid(), field, 'Storage must be owned by the current user.');
}

function inspectDirectory(userDataDir, create = false) {
  validateText(userDataDir, 'userDataDir', 8192, false);
  requireCondition(path.isAbsolute(userDataDir) && !/[\r\n]/.test(userDataDir), 'userDataDir', 'An absolute application data directory is required.');
  const absolute = path.resolve(userDataDir);
  requireCondition(absolute !== path.parse(absolute).root, 'userDataDir');
  let current = path.parse(absolute).root;
  for (const component of absolute.slice(current.length).split(path.sep)) {
    current = path.join(current, component);
    let stats = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stats && !create) return null;
    if (!stats) {
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      stats = fs.lstatSync(current);
    }
    // macOS exposes these root-owned, fixed system aliases to its private tree.
    const systemAlias = process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(current) && stats.isSymbolicLink() &&
      stats.uid === 0 && fs.realpathSync(current) === `/private${current}`;
    if ((!stats.isDirectory() && !systemAlias) || (stats.isSymbolicLink() && !systemAlias)) {
      fail('TEAM_UNSAFE_PATH', 'Application data directories cannot use symbolic links.', 'userDataDir');
    }
  }
  const canonical = fs.realpathSync(absolute);
  const stats = fs.lstatSync(canonical);
  requireSafeOwner(stats, 'userDataDir');
  if (stats.mode & 0o022) fail('TEAM_UNSAFE_PATH', 'Application data directory is writable by another user.', 'userDataDir');
  return { absolute, canonical, stats };
}

function assertDirectoryCurrent(directory) {
  const current = inspectDirectory(directory.absolute);
  if (!current || current.canonical !== directory.canonical || !sameIdentity(current.stats, directory.stats)) {
    fail('TEAM_UNSAFE_PATH', 'Application data directory changed during the operation.', 'userDataDir');
  }
}

function assertSafeFile(stats, field) {
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1 || (stats.mode & 0o777) !== 0o600) {
    fail('TEAM_UNSAFE_PATH', 'Team storage must be a private, non-linked regular file with mode 0600.', field);
  }
  requireSafeOwner(stats, field);
}

function readSnapshot(directory) {
  assertDirectoryCurrent(directory);
  const filename = path.join(directory.canonical, STORE_NAME);
  const stats = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (!stats) return { bytes: null, stats: null, document: createInitialDocument() };
  assertSafeFile(stats, 'teamFile');
  requireCondition(stats.size <= MAX_STORE_BYTES, 'teamFile', 'Team storage exceeds the supported size.');
  const descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let bytes;
  try {
    const opened = fs.fstatSync(descriptor);
    assertSafeFile(opened, 'teamFile');
    if (!sameFileState(stats, opened)) fail('TEAM_CONFLICT', 'Team storage changed while it was being read.');
    bytes = Buffer.alloc(opened.size);
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      const count = fs.readSync(descriptor, bytes, bytesRead, bytes.length - bytesRead, bytesRead);
      if (!count) fail('TEAM_CONFLICT', 'Team storage changed while it was being read.');
      bytesRead += count;
    }
    if (!sameFileState(opened, fs.fstatSync(descriptor))) fail('TEAM_CONFLICT', 'Team storage changed while it was being read.');
  } finally { fs.closeSync(descriptor); }
  assertDirectoryCurrent(directory);
  if (!sameFileState(stats, fs.lstatSync(filename, { throwIfNoEntry: false }))) fail('TEAM_CONFLICT', 'Team storage changed while it was being read.');
  let document;
  try { document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('TEAM_CORRUPT_STORE', 'Team storage is not valid UTF-8 JSON. The original file was not changed.'); }
  try { validateDocument(document); }
  catch { fail('TEAM_CORRUPT_STORE', 'Team storage has an unsupported or invalid schema. The original file was not changed.'); }
  addMissingSpecialistPresets(document);
  return { bytes, stats, document };
}

function loadDocument(userDataDir) {
  if (process.platform === 'win32') return readWindowsSnapshot(userDataDir).document;
  const directory = inspectDirectory(userDataDir);
  return directory ? readSnapshot(directory).document : createInitialDocument();
}

function readWindowsSnapshot(userDataDir) {
  const { runWindowsStorage } = require('./platform-sandbox');
  const response = runWindowsStorage({ operation: 'read', directory: userDataDir, name: STORE_NAME });
  if (response.data === null) return { bytes: null, document: createInitialDocument() };
  if (typeof response.data !== 'string') fail('TEAM_CORRUPT_STORE', 'Invalid private storage response.');
  const bytes = Buffer.from(response.data, 'base64');
  requireCondition(bytes.length <= MAX_STORE_BYTES, 'teamFile', 'Team storage exceeds the supported size.');
  let document;
  try {
    document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    validateDocument(document);
  } catch { fail('TEAM_CORRUPT_STORE', 'Team storage has an unsupported or invalid schema. The original file was not changed.'); }
  addMissingSpecialistPresets(document);
  return { bytes, document };
}

function removeOwnedFile(directory, filename, expectedStats) {
  assertDirectoryCurrent(directory);
  const current = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (sameIdentity(current, expectedStats)) fs.unlinkSync(filename);
}

function assertSnapshotCurrent(directory, baseline) {
  const current = readSnapshot(directory);
  const sameBytes = current.bytes === null ? baseline.bytes === null : baseline.bytes !== null && current.bytes.equals(baseline.bytes);
  if (!sameIdentityOrMissing(current.stats, baseline.stats) || !sameBytes) {
    fail('TEAM_CONFLICT', 'Team storage changed before commit. Reload before saving.');
  }
}

function replaceAtomically(directory, baseline, document, assertLockCurrent) {
  validateDocument(document);
  const bytes = Buffer.from(`${JSON.stringify(document)}\n`, 'utf8');
  requireCondition(bytes.length <= MAX_STORE_BYTES, 'teamFile', 'Team storage exceeds the supported size.');
  const filename = path.join(directory.canonical, STORE_NAME);
  const temporary = path.join(directory.canonical, `.${STORE_NAME}.${randomUUID()}.tmp`);
  let temporaryStats;
  let descriptor;
  let directoryDescriptor;
  try {
    assertDirectoryCurrent(directory);
    directoryDescriptor = fs.openSync(directory.canonical, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    if (!sameIdentity(fs.fstatSync(directoryDescriptor), directory.stats)) fail('TEAM_UNSAFE_PATH', 'Application data directory changed.');
    descriptor = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    temporaryStats = fs.fstatSync(descriptor);
    fs.fchmodSync(descriptor, 0o600);
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    assertSafeFile(fs.lstatSync(temporary), 'temporaryFile');
    if (!sameIdentity(fs.lstatSync(temporary), temporaryStats)) fail('TEAM_UNSAFE_PATH', 'Temporary team storage changed.');
    fs.fsyncSync(directoryDescriptor);
    assertSnapshotCurrent(directory, baseline);
    assertLockCurrent();
    fs.renameSync(temporary, filename);
    try { fs.fsyncSync(directoryDescriptor); }
    catch { fail('TEAM_DURABILITY_UNCERTAIN', 'Team configuration was replaced but its durability could not be confirmed. Reload before retrying.',
      undefined, { committed: true, currentRevision: document.revision }); }
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (directoryDescriptor !== undefined) fs.closeSync(directoryDescriptor);
    if (temporaryStats) removeOwnedFile(directory, temporary, temporaryStats);
  }
}

function sameIdentityOrMissing(first, second) {
  return (first === null && second === null) || sameIdentity(first, second);
}

function writeDocument(userDataDir, expectedRevision, mutate) {
  validateVersion(expectedRevision, 'expectedRevision', true);
  if (process.platform === 'win32') {
    const baseline = readWindowsSnapshot(userDataDir);
    if (baseline.document.revision !== expectedRevision) fail('TEAM_CONFLICT', 'Team configuration changed. Reload before saving.', 'expectedRevision',
      { expectedRevision, currentRevision: baseline.document.revision });
    const document = structuredClone(baseline.document);
    mutate(document);
    document.revision = validateVersion(document.revision + 1, 'revision');
    validateDocument(document);
    const bytes = Buffer.from(`${JSON.stringify(document)}\n`, 'utf8');
    requireCondition(bytes.length <= MAX_STORE_BYTES, 'teamFile', 'Team storage exceeds the supported size.');
    require('./platform-sandbox').runWindowsStorage({ operation: 'write', directory: userDataDir, name: STORE_NAME,
      expected: baseline.bytes?.toString('base64') ?? null, data: bytes.toString('base64') });
    return publicDocument(document);
  }
  const directory = inspectDirectory(userDataDir, true);
  const lockfile = path.join(directory.canonical, `${STORE_NAME}.lock`);
  let descriptor;
  let lockStats;
  try {
    try {
      descriptor = fs.openSync(lockfile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST' && error.code !== 'ELOOP') throw error;
      const existing = fs.lstatSync(lockfile, { throwIfNoEntry: false });
      if (existing) assertSafeFile(existing, 'lockFile');
      fail('TEAM_BUSY', 'Team configuration is locked. Retry after the other writer finishes; abandoned locks require host recovery.');
    }
    lockStats = fs.fstatSync(descriptor);
    fs.fchmodSync(descriptor, 0o600);
    assertSafeFile(fs.fstatSync(descriptor), 'lockFile');
    const baseline = readSnapshot(directory);
    if (baseline.document.revision !== expectedRevision) fail('TEAM_CONFLICT', 'Team configuration changed. Reload before saving.', 'expectedRevision',
      { expectedRevision, currentRevision: baseline.document.revision });
    const document = structuredClone(baseline.document);
    mutate(document);
    document.revision = validateVersion(document.revision + 1, 'revision');
    replaceAtomically(directory, baseline, document, () => {
      const currentLock = fs.lstatSync(lockfile, { throwIfNoEntry: false });
      if (!sameIdentity(currentLock, lockStats)) fail('TEAM_CONFLICT', 'Team configuration lock changed.');
      assertSafeFile(currentLock, 'lockFile');
    });
    return publicDocument(document);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (lockStats) removeOwnedFile(directory, lockfile, lockStats);
  }
}

function canonicalRepoPath(repoPath) {
  validateText(repoPath, 'repoPath', 8192, false);
  requireCondition(path.isAbsolute(repoPath) && !/[\r\n]/.test(repoPath), 'repoPath', 'An absolute project directory is required.');
  let canonical;
  try {
    canonical = fs.realpathSync(repoPath);
    requireCondition(fs.statSync(canonical).isDirectory(), 'repoPath', 'Project path must be a directory.');
  } catch (error) {
    if (error.code === 'TEAM_INVALID_INPUT') throw error;
    fail('TEAM_PROJECT_UNAVAILABLE', 'Project directory is unavailable.', 'repoPath');
  }
  return validateStoredRepoPath(canonical, 'repoPath');
}

function loadTeam(userDataDir) {
  return publicDocument(loadDocument(userDataDir));
}

// Both save methods return the refreshed public document, including its CAS revision.
function saveTeamEntry(userDataDir, kind, input, expectedRevision) {
  requireCondition(ENTRY_KINDS.includes(kind), 'kind', 'Only roles, skills, and servers can be edited.');
  const validators = { roles: validateRole, skills: validateSkill, servers: validateServer };
  const entry = validators[kind](input);
  return writeDocument(userDataDir, expectedRevision, document => {
    const previous = document[kind].find(candidate => candidate.id === entry.id);
    if (previous?.preset) fail('TEAM_PRESET_IMMUTABLE', 'Built-in roles cannot be edited. Copy to a new identifier.', 'id');
    entry.version = previous ? validateVersion(previous.version + 1, 'version') : 1;
    const currentCount = kind === 'roles' ? document.roles.filter(role => !role.preset || !role.id.startsWith('preset-')).length : document[kind].length;
    requireCondition(document.history[kind].length < MAX_HISTORY_ENTRIES && (previous || currentCount < MAX_CATALOG_ENTRIES), kind,
      'Configuration history is full.');
    if (kind === 'roles') {
      const pins = captureCapabilityPins(document, entry.skillIds, entry.mcpTools);
      document.rolePins.push({ roleId: entry.id, roleVersion: entry.version, ...pins });
    }
    if (previous) document.history[kind].push(structuredClone(previous));
    document[kind] = [...document[kind].filter(candidate => candidate.id !== entry.id), entry];
  });
}

function saveProjectGrant(userDataDir, repoPath, input, expectedRevision) {
  const canonical = canonicalRepoPath(repoPath);
  const grant = validateGrant(input);
  return writeDocument(userDataDir, expectedRevision, document => {
    requireReference(grant.roleIds.every(roleId => document.roles.some(role => role.id === roleId)), 'grant.roleIds');
    grant.version = document.projects[canonical] ? validateVersion(document.projects[canonical].version + 1, 'grant.version') : 1;
    document.projectPins[canonical] = captureCapabilityPins(document, grant.skillIds, grant.mcpTools);
    document.projects[canonical] = grant;
  });
}

function isReadOnlyRole(role) {
  return role.kind !== 'execute' || !role.permissions.write;
}

function requireGranted(condition, field) {
  if (!condition) fail('TEAM_NOT_AUTHORIZED', 'The project has not explicitly authorized a required role or capability.', field);
}

function compileRolePolicy(userDataDir, repoPath, selection, defaults = { provider: 'codex', model: '' }) {
  validateRecord(selection, 'selection', ['roleId', 'roleVersion', 'provider', 'model'], ['roleId']);
  validateIdentifier(selection.roleId, 'selection.roleId');
  if (Object.hasOwn(selection, 'roleVersion')) validateVersion(selection.roleVersion, 'selection.roleVersion');
  if (Object.hasOwn(selection, 'provider')) validateProvider(selection.provider, 'selection.provider');
  if (Object.hasOwn(selection, 'model')) validateModel(selection.model, 'selection.model');
  validateRecord(defaults, 'defaults', ['provider', 'model']);
  validateProvider(defaults.provider, 'defaults.provider');
  validateModel(defaults.model, 'defaults.model');
  const canonical = canonicalRepoPath(repoPath);
  const document = loadDocument(userDataDir);
  const grant = document.projects[canonical];
  requireGranted(grant, 'project');
  requireGranted(grant.roleIds.includes(selection.roleId), 'roleId');
  const currentRole = document.roles.find(candidate => candidate.id === selection.roleId);
  requireReference(currentRole, 'roleId');
  const role = findEntryVersion(document, 'roles', selection.roleId, selection.roleVersion || currentRole.version);
  requireReference(role, 'roleVersion');
  if (!currentRole.enabled || !role.enabled) fail('TEAM_DISABLED', 'The selected role is disabled.', 'roleId');
  const provider = selection.provider ?? role.provider ?? defaults.provider;
  const model = Object.hasOwn(selection, 'model') ? selection.model : role.model || (provider === defaults.provider ? defaults.model : '');
  requireGranted(grant.providers.includes(provider), 'provider');
  const preferredAccount = ACCOUNT_DEFINITIONS.find(account => account.id === role.accountId);
  const account = preferredAccount.provider === provider ? preferredAccount : ACCOUNT_DEFINITIONS.find(candidate => candidate.id === `${provider}-cli`);
  requireGranted(account && account.provider === provider && grant.accountIds.includes(account.id), 'accountId');
  requireGranted(!role.permissions.read || grant.permissions.read, 'permissions.read');
  requireGranted(!role.permissions.write || grant.permissions.write, 'permissions.write');
  for (const command of role.permissions.commands) requireGranted(grant.permissions.commands.includes(command), 'permissions.commands');
  const rolePins = document.rolePins.find(pins => pins.roleId === role.id && pins.roleVersion === role.version);
  const grantPins = document.projectPins[canonical];
  const skills = role.skillIds.map(skillId => {
    requireGranted(grant.skillIds.includes(skillId), 'skillIds');
    const skill = document.skills.find(candidate => candidate.id === skillId);
    requireReference(skill, 'skillIds');
    if (!skill.enabled) fail('TEAM_DISABLED', 'A required skill is disabled.', 'skillIds');
    requireCurrentCapability(skill, rolePins.skills[skillId], grantPins.skills[skillId], 'skillIds');
    return structuredClone(skill);
  });
  if (isReadOnlyRole(role) && role.mcpTools.length) fail('TEAM_READ_ONLY_MCP_UNSUPPORTED',
    'MCP is unavailable to read-only roles: no host adapter currently proves tool read-only behavior.', 'mcpTools');
  const servers = [];
  for (const toolKey of role.mcpTools) {
    requireGranted(grant.mcpTools.includes(toolKey), 'mcpTools');
    const { serverId, toolName } = parseToolKey(toolKey, 'mcpTools');
    const server = document.servers.find(candidate => candidate.id === serverId);
    requireReference(server, 'mcpTools');
    if (!server.enabled) fail('TEAM_DISABLED', 'A required MCP server is disabled.', 'mcpTools');
    // Remote servers do not provide immutable versions. Never silently rebind an old role or grant.
    requireCurrentCapability(server, rolePins.servers[serverId], grantPins.servers[serverId], 'mcpTools');
    const tool = server.tools.find(candidate => candidate.name === toolName);
    requireReference(tool, 'mcpTools');
    const scopes = SCOPE_BINDINGS.filter(binding => Object.hasOwn(tool.bindings, binding));
    const remoteProjectMapping = tool.projectRepoPath === canonical;
    const isScopeIdentifier = value => typeof value === 'string' ? Boolean(value.trim()) && !value.includes('*') : Number.isSafeInteger(value) && value > 0;
    const validScope = value => Array.isArray(value) ? value.length > 0 && value.every(isScopeIdentifier) : isScopeIdentifier(value);
    if ((tool.projectRepoPath && !remoteProjectMapping) || !scopes.length ||
        scopes.some(binding => !validScope(tool.bindings[binding])) ||
        (!remoteProjectMapping && scopes.some(binding => tool.bindings[binding] !== canonical))) fail('TEAM_PROJECT_SCOPE_MISMATCH',
      'MCP tools require fixed canonical project bindings matching this project.', 'mcpTools.bindings');
    const scopeParameters = SCOPE_BINDINGS.filter(binding => Object.hasOwn(tool.inputSchema.properties || {}, binding));
    if (scopeParameters.some(binding => !Object.hasOwn(tool.bindings, binding) || (!remoteProjectMapping && tool.bindings[binding] !== canonical))) {
      fail('TEAM_PROJECT_SCOPE_MISMATCH', 'Every declared project scope selector must be fixed to the authorized project.', 'mcpTools.bindings');
    }
    let allowedServer = servers.find(candidate => candidate.id === serverId);
    if (!allowedServer) {
      allowedServer = { ...structuredClone(server), tools: [] };
      servers.push(allowedServer);
    }
    allowedServer.tools.push(structuredClone(tool));
  }
  const instructions = [role.instructions, role.input && `Input contract:\n${role.input}`, role.output && `Output contract:\n${role.output}`,
    ...skills.map(skill => `Skill ${skill.id}@${skill.version} (${skill.name}):\n${skill.body}`)].filter(Boolean).join('\n\n');
  return { repoPath: canonical, role: structuredClone(role), provider, model, grantVersion: grant.version,
    permissions: structuredClone(role.permissions), skills, servers, account: structuredClone(account), instructions };
}

function requireCurrentCapability(current, roleVersion, grantVersion, field) {
  if (current.version !== roleVersion || current.version !== grantVersion) fail('TEAM_CAPABILITY_CHANGED',
    'A capability version changed. Refresh the role and explicitly approve the current project capability version.', field);
}

function assertPolicyCurrent(userDataDir, policy) {
  validateRecord(policy, 'policy', ['repoPath', 'role', 'provider', 'model', 'grantVersion', 'permissions', 'skills', 'servers', 'account', 'instructions']);
  validateRole(policy.role, 'policy.role', true);
  validateProvider(policy.provider, 'policy.provider');
  validateModel(policy.model, 'policy.model');
  validateVersion(policy.grantVersion, 'policy.grantVersion');
  validatePermissions(policy.permissions, 'policy.permissions');
  validateArray(policy.skills, 'policy.skills', (skill, field) => validateSkill(skill, field, true));
  validateArray(policy.servers, 'policy.servers', (server, field) => validateServer(server, field, true));
  validateRecord(policy.account, 'policy.account', ['id', 'provider', 'source', 'name']);
  validateIdentifier(policy.account.id, 'policy.account.id');
  validateProvider(policy.account.provider, 'policy.account.provider');
  requireCondition(['cli', 'stored'].includes(policy.account.source), 'policy.account.source');
  validateText(policy.account.name, 'policy.account.name', 200, false);
  validateText(policy.instructions, 'policy.instructions', MAX_STORE_BYTES);
  const current = compileRolePolicy(userDataDir, policy.repoPath,
    { roleId: policy.role.id, roleVersion: policy.role.version, provider: policy.provider, model: policy.model },
    { provider: policy.provider, model: policy.model });
  if (!isDeepStrictEqual(current, policy)) fail('TEAM_POLICY_STALE', 'The policy or its authorization changed. Compile a new policy before dispatch.');
  return current;
}

module.exports = { loadTeam, saveTeamEntry, saveProjectGrant, compileRolePolicy, assertPolicyCurrent };
