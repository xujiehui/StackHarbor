'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const FILE_LIMIT = 256 * 1024;
const ARGUMENT_LIMIT = 64 * 1024;
const RESULT_LIMIT = 32 * 1024;
const DEFAULT_PROTECTED_PATHS = ['.env*', 'migrations/*', 'package-lock.json'];
const TOOL_NAMES = ['read_file', 'list_files', 'write_file', 'run_command', 'mcp'];

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function assertActive(signal) {
  if (signal?.aborted) throw Object.assign(failure('ROLE_CANCELLED', 'Role execution was cancelled'), { name: 'AbortError' });
}

async function authorize(policy, signal, checkAuthorization) {
  assertActive(signal);
  const authorization = await awaitHost(() => checkAuthorization(policy), signal);
  assertActive(signal);
  if (authorization !== undefined && authorization !== true) {
    throw failure('ROLE_AUTHORIZATION_REVOKED', 'Role authorization was revoked');
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function validateJson(value, depth = 0) {
  if (depth > 32) throw failure('ROLE_INVALID_ARGUMENTS', 'Tool arguments are nested too deeply');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (!Array.isArray(value) && !isRecord(value)) throw failure('ROLE_INVALID_ARGUMENTS', 'Tool arguments must be JSON data');
  for (const [name, content] of Object.entries(value)) {
    if (['__proto__', 'constructor', 'prototype'].includes(name)) {
      throw failure('ROLE_INVALID_ARGUMENTS', 'Tool arguments contain an unsafe key');
    }
    validateJson(content, depth + 1);
  }
}

function validateArguments(argumentsValue, allowedFields) {
  if (!isRecord(argumentsValue)) throw failure('ROLE_INVALID_ARGUMENTS', 'Tool arguments must be an object');
  validateJson(argumentsValue);
  if (Buffer.byteLength(JSON.stringify(argumentsValue)) > ARGUMENT_LIMIT) {
    throw failure('ROLE_ARGUMENT_LIMIT', 'Tool arguments exceed 64 KiB');
  }
  if (Object.keys(argumentsValue).some(name => !allowedFields.includes(name))) {
    throw failure('ROLE_INVALID_ARGUMENTS', 'Tool arguments contain undeclared fields');
  }
}

function truncateUtf8(value, maximumBytes) {
  const buffer = Buffer.from(value);
  if (buffer.length <= maximumBytes) return value;
  let end = maximumBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString('utf8');
}

function boundResult(result) {
  let serialized;
  try { serialized = JSON.stringify(result === undefined ? null : result); }
  catch { throw failure('ROLE_INVALID_TOOL_RESULT', 'Host tools must return serializable JSON'); }
  if (typeof serialized !== 'string') throw failure('ROLE_INVALID_TOOL_RESULT', 'Invalid host tool result');
  if (Buffer.byteLength(serialized) <= RESULT_LIMIT) return JSON.parse(serialized);
  // JSON text can double in size when quoted again; keep the entire envelope bounded.
  return { truncated: true, text: truncateUtf8(serialized, (RESULT_LIMIT - 128) / 2) };
}

function normalizeRelativePath(value, allowRoot = false) {
  if (allowRoot && (value === undefined || value === '.' || value === '')) return '.';
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 4096
    || /[\u0000-\u001f\u007f\\]/.test(value) || path.isAbsolute(value) || path.win32.isAbsolute(value)
    || /^[a-z]:/i.test(value)) throw failure('ROLE_UNSAFE_PATH', 'Only worktree-relative paths are allowed');
  const normalized = value.replace(/^\.\//, '').replace(/\/$/, '');
  const segments = normalized.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) {
    throw failure('ROLE_UNSAFE_PATH', 'Parent traversal and empty path segments are forbidden');
  }
  if (segments.some(isSensitiveName)) throw failure('ROLE_UNSAFE_PATH', 'Repository metadata and sensitive files are forbidden');
  return normalized;
}

function isSensitiveName(name) {
  return /^(?:\.git|\.hg|\.svn|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.DS_Store)$/i.test(name)
    || /^\.env/i.test(name)
    || /(?:credentials?|private[-_ .]?key|secrets?)(?:[._-]|$)/i.test(name)
    || /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?|\.netrc|\.npmrc|\.pypirc|\.gitconfig|\.git-credentials|\.gitmodules)$/i.test(name)
    || /\.(?:pem|key|p12|pfx|keystore|jks)$/i.test(name);
}

function compileProtectedPaths(patterns) {
  if (!Array.isArray(patterns) || patterns.length > 100) throw failure('ROLE_INVALID_POLICY', 'Invalid protected paths configuration');
  return patterns.map(rawPattern => {
    if (typeof rawPattern !== 'string' || !rawPattern || rawPattern.length > 4096
      || /[?\[\]{}()!\\\u0000-\u001f]/.test(rawPattern) || path.isAbsolute(rawPattern)
      || /^[a-z]:/i.test(rawPattern)) throw failure('ROLE_INVALID_POLICY', 'Protected paths support only literal paths, *, and whole-segment **');
    const pattern = rawPattern.replace(/^\.\//, '').replace(/\/$/, '');
    const segments = pattern.split('/');
    if (segments.some(segment => !segment || segment === '..' || segment === '.'
      || (segment.includes('**') && segment !== '**'))) throw failure('ROLE_INVALID_POLICY', 'Unsupported protected path wildcard');
    const escapedSegments = segments.map((segment, index) => {
      if (segment === '**') return index === segments.length - 1 ? '.*' : '(?:[^/]+/)*';
      return segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')
        + (index < segments.length - 1 ? '/' : '');
    });
    return { basenameOnly: !pattern.includes('/'), expression: new RegExp(`^${escapedSegments.join('')}$`, 'i') };
  });
}

function assertNotProtected(relativePath, patterns) {
  const segments = relativePath.split('/');
  for (let count = 1; count <= segments.length; count++) {
    const prefix = segments.slice(0, count).join('/');
    if (patterns.some(pattern => pattern.expression.test(pattern.basenameOnly ? segments[count - 1] : prefix))) {
      throw failure('ROLE_PROTECTED_PATH', 'Writing protected paths is forbidden');
    }
  }
}

function sameInode(first, second) {
  return first.dev === second.dev && first.ino === second.ino;
}

function assertRegularFile(statistics) {
  if (!statistics.isFile() || statistics.isSymbolicLink() || statistics.nlink !== 1) {
    throw failure('ROLE_UNSAFE_PATH', 'Symlinks, hardlinks, and non-regular files are forbidden');
  }
  if (statistics.size > FILE_LIMIT) throw failure('ROLE_FILE_LIMIT', 'The file exceeds 256 KiB');
}

function inspectFile(filename, allowMissing = false) {
  try {
    const statistics = fs.lstatSync(filename);
    assertRegularFile(statistics);
    return statistics;
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return null;
    throw error;
  }
}

function verifyDirectories(directories) {
  for (const directory of directories) {
    const current = fs.lstatSync(directory.filename);
    if (!current.isDirectory() || current.isSymbolicLink() || !sameInode(current, directory.statistics)) {
      throw failure('ROLE_UNSAFE_PATH', 'A worktree directory changed during access or contains a symlink');
    }
  }
}

function verifyFileIdentity(filename, expected) {
  const current = inspectFile(filename, expected === null);
  if ((expected === null) !== (current === null) || (current && (!sameInode(current, expected)
    || current.size !== expected.size || current.mtimeMs !== expected.mtimeMs || current.ctimeMs !== expected.ctimeMs))) {
    throw failure('ROLE_UNSAFE_PATH', 'The file changed during access');
  }
}

async function awaitHost(operation, signal) {
  assertActive(signal);
  if (!signal) return operation();
  let abortListener;
  const aborted = new Promise((resolve, reject) => {
    abortListener = () => {
      try { assertActive(signal); } catch (error) { reject(error); }
    };
    signal.addEventListener('abort', abortListener, { once: true });
  });
  try {
    assertActive(signal);
    const result = await Promise.race([Promise.resolve().then(() => {
      assertActive(signal);
      return operation();
    }), aborted]);
    assertActive(signal);
    return result;
  } finally {
    signal.removeEventListener('abort', abortListener);
  }
}

function schemaFailure() {
  return failure('ROLE_MCP_ARGUMENTS', 'MCP arguments do not satisfy the approved tool inputSchema');
}

function validateSchema(value, schema, rootSchema = schema, depth = 0) {
  if (depth > 32) throw schemaFailure();
  if (schema === true) return;
  if (schema === false || !isRecord(schema)) throw schemaFailure();
  const supported = ['$schema', '$id', '$defs', 'definitions', '$ref', 'title', 'description', 'default', 'examples',
    'type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'anyOf', 'oneOf', 'allOf',
    'minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minItems', 'maxItems',
    'minProperties', 'maxProperties', 'uniqueItems'];
  if (Object.keys(schema).some(name => !supported.includes(name))) {
    throw failure('ROLE_MCP_SCHEMA', 'The MCP inputSchema contains unsupported constraints; invocation was denied');
  }
  if (schema.$ref !== undefined) {
    if (typeof schema.$ref !== 'string' || !schema.$ref.startsWith('#/')) throw schemaFailure();
    const referenced = schema.$ref.slice(2).split('/').reduce((current, name) => {
      const decoded = name.replace(/~1/g, '/').replace(/~0/g, '~');
      return isRecord(current) && Object.hasOwn(current, decoded) ? current[decoded] : undefined;
    }, rootSchema);
    validateSchema(value, referenced, rootSchema, depth + 1);
  }
  for (const combinator of ['anyOf', 'oneOf', 'allOf']) {
    if (schema[combinator] === undefined) continue;
    if (!Array.isArray(schema[combinator]) || !schema[combinator].length) throw schemaFailure();
    let matches = 0;
    for (const alternative of schema[combinator]) {
      try { validateSchema(value, alternative, rootSchema, depth + 1); matches++; }
      catch (error) { if (error.code !== 'ROLE_MCP_ARGUMENTS') throw error; }
    }
    if ((combinator === 'anyOf' && matches === 0) || (combinator === 'oneOf' && matches !== 1)
      || (combinator === 'allOf' && matches !== schema[combinator].length)) throw schemaFailure();
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.some(option => isDeepStrictEqual(option, value)))) throw schemaFailure();
  if (Object.hasOwn(schema, 'const') && !isDeepStrictEqual(schema.const, value)) throw schemaFailure();
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const validTypes = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];
    if (!types.length || types.some(type => !validTypes.includes(type))) throw schemaFailure();
    const matches = types.some(type => type === 'object' ? isRecord(value) : type === 'array' ? Array.isArray(value)
      : type === 'null' ? value === null : type === 'integer' ? Number.isInteger(value) : typeof value === type);
    if (!matches) throw schemaFailure();
  }
  const checkBound = (keyword, actual, comparison) => {
    if (schema[keyword] === undefined) return;
    if (typeof schema[keyword] !== 'number' || !Number.isFinite(schema[keyword]) || !comparison(actual, schema[keyword])) throw schemaFailure();
  };
  if (typeof value === 'string') {
    checkBound('minLength', [...value].length, (actual, bound) => actual >= bound);
    checkBound('maxLength', [...value].length, (actual, bound) => actual <= bound);
  }
  if (typeof value === 'number') {
    checkBound('minimum', value, (actual, bound) => actual >= bound);
    checkBound('maximum', value, (actual, bound) => actual <= bound);
    checkBound('exclusiveMinimum', value, (actual, bound) => actual > bound);
    checkBound('exclusiveMaximum', value, (actual, bound) => actual < bound);
  }
  if (Array.isArray(value)) {
    checkBound('minItems', value.length, (actual, bound) => actual >= bound);
    checkBound('maxItems', value.length, (actual, bound) => actual <= bound);
    if (schema.uniqueItems === true && value.some((entry, index) => value.slice(0, index).some(previous => isDeepStrictEqual(previous, entry)))) throw schemaFailure();
    if (schema.items !== undefined) value.forEach(entry => validateSchema(entry, schema.items, rootSchema, depth + 1));
  }
  if (isRecord(value)) {
    if (schema.properties !== undefined && !isRecord(schema.properties)) throw schemaFailure();
    if (schema.required !== undefined && (!Array.isArray(schema.required)
      || schema.required.some(name => typeof name !== 'string' || !Object.hasOwn(value, name)))) throw schemaFailure();
    checkBound('minProperties', Object.keys(value).length, (actual, bound) => actual >= bound);
    checkBound('maxProperties', Object.keys(value).length, (actual, bound) => actual <= bound);
    for (const [name, content] of Object.entries(value)) {
      if (Object.hasOwn(schema.properties || {}, name)) validateSchema(content, schema.properties[name], rootSchema, depth + 1);
      else if (schema.additionalProperties !== undefined) validateSchema(content, schema.additionalProperties, rootSchema, depth + 1);
    }
  }
}

function createRoleTools({ policy, worktreePath, signal, checkAuthorization, executeCommand, callMcp } = {}) {
  if (!isRecord(policy) || !isRecord(policy.role) || !isRecord(policy.permissions)
    || typeof checkAuthorization !== 'function' || typeof worktreePath !== 'string' || !path.isAbsolute(worktreePath)) {
    throw failure('ROLE_INVALID_POLICY', 'Invalid role policy, worktree, or authorization checker');
  }
  if (typeof fs.constants.O_NOFOLLOW !== 'number') throw failure('ROLE_UNSAFE_PATH', 'This platform lacks safe file opening flags');
  const protectedPatterns = compileProtectedPaths(policy.protectedPaths ?? DEFAULT_PROTECTED_PATHS);
  let root;

  function getRoot() {
    const statistics = fs.lstatSync(worktreePath);
    if (!statistics.isDirectory() || statistics.isSymbolicLink()) throw failure('ROLE_UNSAFE_PATH', 'The worktree must be a non-symlink directory');
    const canonicalPath = fs.realpathSync(worktreePath);
    if (!root) root = { filename: canonicalPath, statistics };
    if (canonicalPath !== root.filename || !sameInode(statistics, root.statistics)) throw failure('ROLE_UNSAFE_PATH', 'The worktree directory was replaced');
    return root;
  }

  function locate(relativePath, directory = false) {
    const rootDirectory = getRoot();
    const segments = relativePath === '.' ? [] : relativePath.split('/');
    const parentSegments = directory ? segments : segments.slice(0, -1);
    const directories = [rootDirectory];
    let filename = rootDirectory.filename;
    for (const segment of parentSegments) {
      filename = path.join(filename, segment);
      const statistics = fs.lstatSync(filename);
      if (!statistics.isDirectory() || statistics.isSymbolicLink()) throw failure('ROLE_UNSAFE_PATH', 'The path contains a symlink or non-directory');
      directories.push({ filename, statistics });
    }
    verifyDirectories(directories);
    return { filename: directory ? filename : path.join(rootDirectory.filename, ...segments), directories };
  }

  function readFile(argumentsValue) {
    validateArguments(argumentsValue, ['path']);
    if (policy.permissions.read !== true) throw failure('ROLE_PERMISSION_DENIED', 'The role is not permitted to read files');
    const relativePath = normalizeRelativePath(argumentsValue.path);
    const location = locate(relativePath);
    const statistics = inspectFile(location.filename);
    const descriptor = fs.openSync(location.filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(descriptor);
      assertRegularFile(opened);
      if (!sameInode(statistics, opened)) throw failure('ROLE_UNSAFE_PATH', 'The opened file does not match the inspected inode');
      verifyDirectories(location.directories);
      const buffer = Buffer.alloc(FILE_LIMIT + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const received = fs.readSync(descriptor, buffer, bytes, buffer.length - bytes, bytes);
        if (!received) break;
        bytes += received;
      }
      if (bytes > FILE_LIMIT) throw failure('ROLE_FILE_LIMIT', 'The file exceeds 256 KiB');
      assertRegularFile(fs.fstatSync(descriptor));
      verifyDirectories(location.directories);
      verifyFileIdentity(location.filename, opened);
      let content;
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes)); }
      catch { throw failure('ROLE_INVALID_ARGUMENTS', 'Only UTF-8 text files may be read'); }
      if (content.includes('\0') || /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/.test(content)) {
        throw failure('ROLE_UNSAFE_PATH', 'Binary files and private key contents are forbidden');
      }
      return { path: relativePath, content, bytes };
    } finally {
      fs.closeSync(descriptor);
    }
  }

  function listFiles(argumentsValue) {
    validateArguments(argumentsValue, ['path']);
    if (policy.permissions.read !== true) throw failure('ROLE_PERMISSION_DENIED', 'The role is not permitted to list files');
    const relativePath = normalizeRelativePath(argumentsValue.path, true);
    const location = locate(relativePath, true);
    const names = fs.readdirSync(location.filename).sort();
    const entries = [];
    for (const name of names) {
      if (isSensitiveName(name)) continue;
      const statistics = fs.lstatSync(path.join(location.filename, name));
      if (statistics.isSymbolicLink()) continue;
      if (statistics.isDirectory()) entries.push({ path: relativePath === '.' ? name : `${relativePath}/${name}`, type: 'directory' });
      else if (statistics.isFile() && statistics.nlink === 1 && statistics.size <= FILE_LIMIT) {
        entries.push({ path: relativePath === '.' ? name : `${relativePath}/${name}`, type: 'file', bytes: statistics.size });
      }
      if (entries.length === 500) break;
    }
    verifyDirectories(location.directories);
    return { path: relativePath, entries, truncated: names.length > entries.length && entries.length === 500 };
  }

  function assertCanWrite() {
    if (policy.role.kind !== 'execute' || policy.permissions.write !== true) throw failure('ROLE_PERMISSION_DENIED', 'Read-only roles cannot execute side-effecting tools');
  }

  function writeFile(argumentsValue) {
    validateArguments(argumentsValue, ['path', 'content']);
    assertCanWrite();
    const relativePath = normalizeRelativePath(argumentsValue.path);
    assertNotProtected(relativePath, protectedPatterns);
    if (typeof argumentsValue.content !== 'string' || argumentsValue.content.includes('\0')) throw failure('ROLE_INVALID_ARGUMENTS', 'File contents must be a text string');
    const content = Buffer.from(argumentsValue.content, 'utf8');
    if (content.length > FILE_LIMIT) throw failure('ROLE_FILE_LIMIT', 'The file exceeds 256 KiB');
    const location = locate(relativePath);
    const previous = inspectFile(location.filename, true);
    const temporaryPath = path.join(path.dirname(location.filename), `.nightshift-role-${randomUUID()}.tmp`);
    let descriptor;
    let temporaryStatistics;
    let created = false;
    try {
      assertActive(signal);
      verifyDirectories(location.directories);
      descriptor = fs.openSync(temporaryPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      temporaryStatistics = fs.fstatSync(descriptor);
      assertRegularFile(temporaryStatistics);
      verifyDirectories(location.directories);
      fs.writeFileSync(descriptor, content);
      if (previous) fs.fchmodSync(descriptor, previous.mode & 0o777);
      fs.fsyncSync(descriptor);
      temporaryStatistics = fs.fstatSync(descriptor);
      assertRegularFile(temporaryStatistics);
      verifyDirectories(location.directories);
      verifyFileIdentity(temporaryPath, temporaryStatistics);
      verifyFileIdentity(location.filename, previous);
      assertActive(signal);
      if (previous) fs.renameSync(temporaryPath, location.filename);
      else {
        // link publishes a complete new file without replacing a concurrently created destination.
        fs.linkSync(temporaryPath, location.filename);
        created = true;
        fs.unlinkSync(temporaryPath);
      }
      verifyDirectories(location.directories);
      const written = inspectFile(location.filename);
      if (!sameInode(written, temporaryStatistics)) throw failure('ROLE_UNSAFE_PATH', 'The write destination changed during commit');
      created = false;
      return { path: relativePath, bytes: content.length, written: true };
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
      verifyDirectories(location.directories);
      for (const filename of [temporaryPath, ...(created ? [location.filename] : [])]) {
        try {
          const statistics = fs.lstatSync(filename);
          if (temporaryStatistics && sameInode(statistics, temporaryStatistics)) fs.unlinkSync(filename);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
  }

  async function runCommand(argumentsValue) {
    validateArguments(argumentsValue, ['command']);
    assertCanWrite();
    const command = argumentsValue.command;
    if (typeof command !== 'string' || !command || !Array.isArray(policy.permissions.commands)
      || !policy.permissions.commands.some(allowed => typeof allowed === 'string' && allowed === command)) {
      throw failure('ROLE_PERMISSION_DENIED', 'Commands must exactly match the host-approved command allowlist');
    }
    if (typeof executeCommand !== 'function') throw failure('ROLE_HOST_REQUIRED', 'Command execution requires a host sandbox adapter');
    const rootDirectory = getRoot();
    verifyDirectories([rootDirectory]);
    return awaitHost(() => executeCommand(command, rootDirectory.filename, signal), signal);
  }

  function getApprovedServers() {
    if (policy.servers === undefined) return [];
    if (!Array.isArray(policy.servers)) throw failure('ROLE_INVALID_POLICY', 'Invalid approved MCP server configuration');
    return policy.servers;
  }

  async function invokeMcp(argumentsValue) {
    validateArguments(argumentsValue, ['serverId', 'tool', 'arguments']);
    assertCanWrite();
    if (typeof argumentsValue.serverId !== 'string' || typeof argumentsValue.tool !== 'string' || !isRecord(argumentsValue.arguments)) {
      throw failure('ROLE_INVALID_ARGUMENTS', 'MCP calls require serverId, tool, and arguments');
    }
    const servers = getApprovedServers().filter(server => server.id === argumentsValue.serverId);
    const definitions = servers.length === 1 && Array.isArray(servers[0].tools)
      ? servers[0].tools.filter(definition => definition.name === argumentsValue.tool) : [];
    if (definitions.length !== 1) throw failure('ROLE_PERMISSION_DENIED', 'The MCP server or full tool definition is not approved');
    if (typeof callMcp !== 'function') throw failure('ROLE_HOST_REQUIRED', 'MCP calls require an approved host transport adapter');
    const server = servers[0];
    const definition = definitions[0];
    const bindings = definition.bindings === undefined ? {} : definition.bindings;
    if (!isRecord(bindings)) throw failure('ROLE_INVALID_POLICY', 'MCP fixed argument bindings must be an object');
    validateJson(bindings);
    for (const [name, value] of Object.entries(bindings)) {
      if (Object.hasOwn(argumentsValue.arguments, name) && !isDeepStrictEqual(argumentsValue.arguments[name], value)) {
        throw failure('ROLE_MCP_BINDING', 'The model cannot override fixed MCP argument bindings');
      }
    }
    const effectiveArguments = JSON.parse(JSON.stringify({ ...argumentsValue.arguments, ...bindings }));
    const scopeFields = ['project', 'projectId', 'project_id', 'projectPath', 'repoId', 'repoPath', 'repository', 'repositoryId',
      'repositoryPath', 'workspaceId', 'url', 'urls', 'cwd', 'root', 'rootPath', 'workdir', 'directory'];
    function validateScopeSelectors(value, topLevel = true) {
      if (!value || typeof value !== 'object') return;
      for (const [field, content] of Object.entries(value)) {
        if (scopeFields.includes(field) && (!topLevel || !Object.hasOwn(bindings, field) || !isDeepStrictEqual(content, bindings[field]))) {
          throw failure('ROLE_MCP_BINDING', 'Every project scope selector must be explicitly fixed by the host');
        }
        if (content && typeof content === 'object') validateScopeSelectors(content, false);
      }
    }
    validateScopeSelectors(effectiveArguments);
    if (Buffer.byteLength(JSON.stringify(effectiveArguments)) > ARGUMENT_LIMIT) throw failure('ROLE_ARGUMENT_LIMIT', 'MCP arguments exceed 64 KiB');
    validateSchema(effectiveArguments, definition.inputSchema);
    return awaitHost(() => callMcp(server, definition, effectiveArguments, signal), signal);
  }

  function describe() {
    const tools = [];
    if (policy.permissions.read === true) {
      tools.push({ name: 'read_file', description: 'Read a UTF-8 regular file, at most 256 KiB, using a worktree-relative path.',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } });
      tools.push({ name: 'list_files', description: 'List immediate safe children of a worktree directory. The default path is .',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, additionalProperties: false } });
    }
    if (policy.role.kind === 'execute' && policy.permissions.write === true) {
      tools.push({ name: 'write_file', description: 'Atomically write a UTF-8 file in an existing worktree directory. Protected paths and links are forbidden.',
        inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } });
      if (typeof executeCommand === 'function' && Array.isArray(policy.permissions.commands) && policy.permissions.commands.length) {
        tools.push({ name: 'run_command', description: 'Run one exact host-approved command in the host sandbox.',
          inputSchema: { type: 'object', properties: { command: { type: 'string', enum: policy.permissions.commands.slice() } }, required: ['command'], additionalProperties: false } });
      }
      if (typeof callMcp === 'function' && getApprovedServers().some(server => Array.isArray(server.tools) && server.tools.length)) {
        tools.push({ name: 'mcp', description: 'Call only an approved MCP server and tool. Fixed bindings cannot be overridden.',
          inputSchema: { type: 'object', properties: { serverId: { type: 'string' }, tool: { type: 'string' }, arguments: { type: 'object' } },
            required: ['serverId', 'tool', 'arguments'], additionalProperties: false },
          servers: getApprovedServers().map(server => ({ id: server.id, tools: (server.tools || []).map(definition => ({
            name: definition.name, description: definition.description, inputSchema: definition.inputSchema,
            boundArguments: Object.keys(definition.bindings || {}),
          })) })) });
      }
    }
    return tools;
  }

  async function execute(name, argumentsValue) {
    await authorize(policy, signal, checkAuthorization);
    if (!TOOL_NAMES.includes(name)) throw failure('ROLE_UNKNOWN_TOOL', 'The model requested an unknown host tool');
    const implementations = { read_file: readFile, list_files: listFiles, write_file: writeFile, run_command: runCommand, mcp: invokeMcp };
    try {
      const result = await implementations[name](argumentsValue);
      assertActive(signal);
      return boundResult(result);
    } catch (error) {
      if (error.code?.startsWith('ROLE_') || error.name === 'AbortError') throw error;
      throw failure('ROLE_TOOL_FAILED', 'The host tool failed; no file or invocation permissions were relaxed');
    }
  }

  return { describe, execute };
}

module.exports = { createRoleTools };
