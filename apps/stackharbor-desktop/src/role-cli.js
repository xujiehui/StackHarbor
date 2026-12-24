'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { parse, stringify } = require('smol-toml');
const { childEnvironment } = require('./execution-policy');
const { buildCodexTextArguments, parseCodexReply } = require('./text-cli');
const { validateModel } = require('./renderer/ai-config');
const { buildSandboxInvocation } = require('./platform-sandbox');
const { terminateProcessTree } = require('./platform-process');

const authenticationNames = {
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
};
const maximumConfigurationBytes = 256 * 1024;
const maximumCredentialBytes = 64 * 1024;
const maximumOutputBytes = 4 * 1024 * 1024;
const failureMessages = {
  policy: '角色 CLI 策略或输入无效。',
  platform: '当前系统缺少可用的原生隔离后端，已阻止未隔离的角色 CLI 启动。',
  sandbox: '无法建立角色 CLI 的原生沙箱，已阻止启动。',
  configuration: '无法安全读取所选 CLI 的最小路由配置。',
  unsupported: '所选 CLI 使用了不能安全隔离的认证或路由配置，请改用显式 API Key 或受支持的登录文件。',
  authentication: '所选认证来源不可用；请由宿主确认已保存凭据，或检查所选 CLI 的登录来源。',
  claudeKeychain: '无法安全迁移仅保存在 macOS 钥匙串中的 Claude OAuth；请使用显式 OAuth 环境令牌、未过期的凭据文件或 API Key。',
  capabilities: 'CLI 版本未声明支持角色必需的禁工具和隔离参数，已阻止模型请求。',
  missing: '未找到或无法启动所选角色 CLI，请检查安装和 PATH。',
  cli: '角色 CLI 请求失败，请检查所选认证、模型、服务地址和网络。',
  response: '角色 CLI 未返回有效的纯文本结果。',
  tools: '角色 CLI 尝试使用原生工具，已终止；角色只能通过宿主 JSON 协议请求工具。',
  secret: '角色 CLI 结果包含认证资料，已阻止输出。',
  canceled: '角色 CLI 请求已取消。',
  timeout: '角色 CLI 请求超时，已终止进程组。',
  output: '角色 CLI 输出超过安全上限，已终止进程组。',
  closed: '角色 CLI 已关闭。',
  busy: '同一角色 CLI 不允许并发模型请求。',
  cleanup: '角色 CLI 临时目录清理失败。',
  auth: '角色 CLI 登录或认证失效，请检查已授权的账号来源。',
  network: '角色 CLI 网络连接失败，请检查服务地址和网络。',
  service: '角色 CLI 模型服务暂不可用，已保留现场。',
  rate_limit: '角色 CLI 报告限流，请等待退避后复核。',
  proxy: '角色 CLI 代理连接或认证失败，请检查代理。',
};

function classifyDiagnostic(output) {
  if (/\b407\b|proxy authentication|代理认证/i.test(output)) return 'proxy';
  if (/\b429\b|rate.?limit|限流/i.test(output)) return 'rate_limit';
  if (/\b(?:502|503|504)\b|overloaded_error|服务暂不可用/i.test(output)) return 'service';
  if (/\b401\b|unauthorized|authentication_error|not (?:logged|signed) in|invalid.?api.?key|未登录/i.test(output)) return 'auth';
  if (/ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|connection (?:failed|reset|refused)|网络连接失败/i.test(output)) return 'network';
  return 'cli';
}

function roleFailure(kind) {
  return Object.assign(new Error(failureMessages[kind] || failureMessages.cli), {
    kind, code: `ROLE_CLI_${kind.toUpperCase()}`,
  });
}

function validateSignal(signal) {
  if (signal !== undefined && (!signal || typeof signal.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
    throw roleFailure('policy');
  }
}

function validateOptions(options) {
  const { policy, execute, commands, sourceHome, signal, onEvent } = options;
  if (!policy || !['codex', 'claude'].includes(policy.provider) ||
      !policy.account || policy.account.provider !== policy.provider ||
      !['cli', 'stored'].includes(policy.account.source) ||
      typeof policy.account.id !== 'string' || !policy.account.id || policy.account.id.length > 255 ||
      (execute !== undefined && typeof execute !== 'function') ||
      (onEvent !== undefined && typeof onEvent !== 'function')) throw roleFailure('policy');
  try { validateModel(policy.model ?? ''); } catch { throw roleFailure('policy'); }
  validateSignal(signal);
  for (const location of [sourceHome, policy.repoPath]) {
    if (location !== undefined && (typeof location !== 'string' || !path.isAbsolute(location) || /[\0\r\n]/.test(location))) {
      throw roleFailure('policy');
    }
  }
  const timeoutMs = policy.timeoutMs ?? 120000;
  const maxOutputBytes = policy.maxOutputBytes ?? 1024 * 1024;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000 ||
      !Number.isInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > maximumOutputBytes) {
    throw roleFailure('policy');
  }
  // Commands are a host-only injection point, never a field in renderer policy.
  const command = commands?.[policy.provider] ?? policy.provider;
  if (typeof command !== 'string' || !command || command.length > 4096 || /[\0\r\n]/.test(command) ||
      (!path.isAbsolute(command) && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(command))) throw roleFailure('policy');
  return { provider: policy.provider, source: policy.account.source, model: policy.model ?? '',
    sourceHome: path.resolve(sourceHome || os.homedir()), repoPath: policy.repoPath,
    timeoutMs, maxOutputBytes, command };
}

function readPrivateFile(filename, limit) {
  let descriptor;
  try {
    const before = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!before) return null;
    if (!before.isFile() || before.isSymbolicLink() || before.size > limit) throw roleFailure('configuration');
    descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > limit) {
      throw roleFailure('configuration');
    }
    const buffer = Buffer.alloc(limit + 1);
    let bytesRead = 0;
    while (bytesRead <= limit) {
      const count = fs.readSync(descriptor, buffer, bytesRead, buffer.length - bytesRead, null);
      if (!count) break;
      bytesRead += count;
    }
    if (bytesRead > limit) throw roleFailure('configuration');
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch { throw roleFailure('configuration'); }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

function parsePrivateJson(content) {
  try {
    const value = JSON.parse(content);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw roleFailure('configuration'); }
}

function writePrivateFile(filename, content) {
  fs.writeFileSync(filename, content, { flag: 'wx', mode: 0o600 });
}

function collectSecrets(value, secrets) {
  if (!value || typeof value !== 'object') return;
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry === 'string' && /token|api[_-]?key|secret|password/i.test(name) && entry) secrets.add(entry);
    else if (entry && typeof entry === 'object') collectSecrets(entry, secrets);
  }
}

function selectEnvironment(provider, source) {
  const environment = { ...childEnvironment(provider) };
  for (const name of Object.values(authenticationNames).flat()) {
    const selectedValue = source === 'cli' ? process.env[name] : environment[name];
    delete environment[name];
    if (authenticationNames[provider].includes(name) && selectedValue &&
        (source === 'cli' || ['OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY'].includes(name))) {
      environment[name] = selectedValue;
    }
  }
  // childEnvironment intentionally allowlists variables; keep IDE and loader injection out as well.
  for (const name of Object.keys(environment)) {
    if (/^(?:CLAUDECODE|CLAUDE_CODE_(?:IDE|SSE|ENTRYPOINT)|CODEX_(?:IDE|SSE)|VSCODE_|CURSOR_|ELECTRON_|NODE_OPTIONS|NODE_PATH|DYLD_)/.test(name)) {
      delete environment[name];
    }
  }
  return environment;
}

function createDirectories() {
  let root;
  try {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-role-'));
    root = fs.realpathSync(root);
    fs.chmodSync(root, 0o700);
    const directories = { root };
    for (const name of ['home', 'codex', 'claude', 'cwd', 'tmp', 'config', 'cache', 'data', 'state']) {
      directories[name] = path.join(root, name);
      fs.mkdirSync(directories[name], { mode: 0o700 });
    }
    return directories;
  } catch {
    if (root) {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* No credentials have been copied yet. */ }
    }
    throw roleFailure('configuration');
  }
}

function safeProviderRoute(configuration) {
  const providerName = configuration.model_provider ?? 'openai';
  if (typeof providerName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(providerName)) {
    throw roleFailure('configuration');
  }
  if (configuration.model_providers !== undefined && (!configuration.model_providers ||
      typeof configuration.model_providers !== 'object' || Array.isArray(configuration.model_providers))) {
    throw roleFailure('configuration');
  }
  if (['exec', 'api_key_helper', 'apiKeyHelper', 'credential_process', 'profile'].some(name => configuration[name] !== undefined)) {
    throw roleFailure('unsupported');
  }
  const provider = Object.hasOwn(configuration.model_providers || {}, providerName) ? configuration.model_providers[providerName] : undefined;
  if (provider === undefined) {
    if (!['openai', 'ollama', 'lmstudio'].includes(providerName)) throw roleFailure('unsupported');
    return { model_provider: providerName };
  }
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) throw roleFailure('configuration');
  const fields = ['name', 'base_url', 'wire_api', 'env_key', 'requires_openai_auth'];
  // Inline headers may contain credentials. Never silently drop them and change authentication.
  if (Object.keys(provider).some(name => !fields.includes(name))) throw roleFailure('unsupported');
  const selectedProvider = {};
  for (const name of fields) {
    const value = provider[name];
    if (value === undefined) continue;
    if (name === 'requires_openai_auth') {
      if (typeof value !== 'boolean') throw roleFailure('configuration');
    } else if (typeof value !== 'string' || !value || value.length > 2048 || /[\0\r\n]/.test(value)) {
      throw roleFailure('configuration');
    }
    selectedProvider[name] = value;
  }
  if (selectedProvider.base_url) {
    let endpoint;
    try { endpoint = new URL(selectedProvider.base_url); } catch { throw roleFailure('configuration'); }
    if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw roleFailure('unsupported');
    }
  } else if (!['openai', 'ollama', 'lmstudio'].includes(providerName)) throw roleFailure('configuration');
  if (selectedProvider.wire_api && !['responses', 'chat'].includes(selectedProvider.wire_api)) throw roleFailure('unsupported');
  if (selectedProvider.env_key && (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(selectedProvider.env_key) ||
      /^(?:HOME|PATH|SHELL|TMP|TEMP|XDG_|NODE_|DYLD_|LD_|BASH|ZSH|ENV$|ELECTRON_|VSCODE_|CURSOR_|GIT_|SSL|REQUESTS_|BUN_|DENO_|PYTHON|PERL|RUBY|CLAUDE|CODEX_HOME|OPENAI_BASE_URL)/.test(selectedProvider.env_key))) {
    throw roleFailure('unsupported');
  }
  return { model_provider: providerName, model_providers: { [providerName]: selectedProvider } };
}

function prepareCodex(settings, directories, environment, secrets, sourceDirectory) {
  const sourceContent = readPrivateFile(path.join(sourceDirectory, 'config.toml'), maximumConfigurationBytes);
  let configuration = {};
  if (sourceContent !== null) {
    try { configuration = parse(sourceContent); } catch { throw roleFailure('configuration'); }
  }
  const route = safeProviderRoute(configuration);
  const model = settings.model || (configuration.model ?? '');
  try { validateModel(model); } catch { throw roleFailure('configuration'); }
  const selectedProvider = route.model_providers?.[route.model_provider];
  if (selectedProvider?.env_key) {
    const value = settings.source === 'stored' ? environment.CODEX_API_KEY || environment.OPENAI_API_KEY : process.env[selectedProvider.env_key];
    if (value) {
      environment[selectedProvider.env_key] = value;
      secrets.add(value);
    }
    if (!value && !selectedProvider.requires_openai_auth) throw roleFailure('authentication');
  }
  let credentials = null;
  if (settings.source === 'cli') {
    const content = readPrivateFile(path.join(sourceDirectory, 'auth.json'), maximumCredentialBytes);
    if (content !== null) {
      credentials = parsePrivateJson(content);
      collectSecrets(credentials, secrets);
      writePrivateFile(path.join(directories.codex, 'auth.json'), content);
    }
  }
  const hasKey = authenticationNames.codex.some(name => environment[name]) || environment[selectedProvider?.env_key];
  const localProvider = ['ollama', 'lmstudio'].includes(route.model_provider);
  if (!hasKey && (settings.source === 'stored' || (!credentials && !localProvider))) throw roleFailure('authentication');
  writePrivateFile(path.join(directories.codex, 'config.toml'), stringify({ ...route, ...(model ? { model } : {}),
    cli_auth_credentials_store: 'file', project_doc_max_bytes: 0, web_search: 'disabled',
    skills: { bundled: { enabled: false }, include_instructions: false },
    tools: { update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } },
    features: { shell_tool: false, unified_exec: false, apps: false, hooks: false, codex_hooks: false,
      plugins: false, browser_use: false, computer_use: false, code_mode: false, js_repl: false,
      multi_agent: false, collab: false, view_image: false, apply_patch_freeform: false },
  }));
  return model;
}

function prepareClaude(settings, directories, environment, secrets, sourceDirectory) {
  if (settings.source === 'stored') {
    if (!environment.ANTHROPIC_API_KEY) throw roleFailure('authentication');
    return;
  }
  // Environment auth is already explicit; do not let a stored host key replace CLI auth.
  if (authenticationNames.claude.some(name => environment[name])) return;
  const content = readPrivateFile(path.join(sourceDirectory, '.credentials.json'), maximumCredentialBytes);
  if (content === null) throw roleFailure('claudeKeychain');
  const sourceCredentials = parsePrivateJson(content);
  const oauth = sourceCredentials.claudeAiOauth;
  if (!oauth || typeof oauth.accessToken !== 'string' || !oauth.accessToken || oauth.accessToken.length > 16384 ||
      /[\0\r\n]/.test(oauth.accessToken) ||
      (oauth.expiresAt !== undefined && (!Number.isFinite(oauth.expiresAt) || oauth.expiresAt <= Date.now()))) {
    throw roleFailure('unsupported');
  }
  const selectedOauth = { accessToken: oauth.accessToken };
  for (const name of ['refreshToken', 'expiresAt', 'scopes', 'subscriptionType', 'rateLimitTier']) {
    const value = oauth[name];
    if (value === undefined) continue;
    if (name === 'scopes' ? !Array.isArray(value) || value.some(scope => typeof scope !== 'string') :
        value !== null && !['string', 'number'].includes(typeof value)) throw roleFailure('configuration');
    selectedOauth[name] = value;
  }
  collectSecrets({ claudeAiOauth: selectedOauth }, secrets);
  writePrivateFile(path.join(directories.claude, '.credentials.json'), JSON.stringify({ claudeAiOauth: selectedOauth }));
  // macOS may prefer Keychain over a credentials file. An explicit exported access token
  // avoids looking up the original Keychain service; refresh never touches the source.
  environment.CLAUDE_CODE_OAUTH_TOKEN = selectedOauth.accessToken;
  const accountFile = process.env.CLAUDE_CONFIG_DIR ? path.join(sourceDirectory, '.claude.json') : path.join(settings.sourceHome, '.claude.json');
  const accountContent = readPrivateFile(accountFile, maximumConfigurationBytes);
  if (accountContent !== null) {
    const account = parsePrivateJson(accountContent).oauthAccount;
    if (account && typeof account === 'object' && !Array.isArray(account)) {
      const selectedAccount = {};
      for (const name of ['accountUuid', 'emailAddress', 'organizationUuid', 'displayName', 'billingType', 'hasExtraUsageEnabled']) {
        if (typeof account[name] === 'string' || typeof account[name] === 'boolean') selectedAccount[name] = account[name];
      }
      writePrivateFile(path.join(directories.home, '.claude.json'), JSON.stringify({ oauthAccount: selectedAccount }));
      writePrivateFile(path.join(directories.claude, '.claude.json'), JSON.stringify({ oauthAccount: selectedAccount }));
    }
  }
}

function canonicalLocation(location) {
  let ancestor = path.resolve(location);
  const suffix = [];
  while (true) {
    try { return path.join(fs.realpathSync(ancestor), ...suffix); }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code) || ancestor === path.dirname(ancestor)) throw roleFailure('sandbox');
      suffix.unshift(path.basename(ancestor));
      ancestor = path.dirname(ancestor);
    }
  }
}

function getRoleNetworkDomains(settings, directories, environment) {
  const domains = new Set(settings.provider === 'codex'
    ? ['api.openai.com', 'chatgpt.com', '*.chatgpt.com', 'auth.openai.com']
    : ['api.anthropic.com', 'console.anthropic.com', 'auth.anthropic.com', 'claude.ai', 'api.claude.com', 'platform.claude.com']);
  const routes = [settings.provider === 'codex' ? environment.OPENAI_BASE_URL : environment.ANTHROPIC_BASE_URL];
  if (settings.provider === 'codex') {
    const configuration = parse(fs.readFileSync(path.join(directories.codex, 'config.toml'), 'utf8'));
    routes.push(configuration.model_providers?.[configuration.model_provider]?.base_url);
    if (configuration.model_provider === 'ollama') routes.push('http://127.0.0.1:11434', 'http://localhost:11434');
    if (configuration.model_provider === 'lmstudio') routes.push('http://127.0.0.1:1234', 'http://localhost:1234');
  }
  for (const route of routes.filter(Boolean)) {
    const endpoint = new URL(route);
    if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw roleFailure('configuration');
    domains.add(endpoint.host);
  }
  return [...domains];
}

function sandboxInvocation(settings, directories, sourceDirectories, environment) {
  if (process.platform !== 'darwin') {
    const denied = [...Object.values(sourceDirectories), settings.repoPath, path.resolve(__dirname, '..'),
      directories.codex + '/skills', directories.home + '/.agents', directories.home + '/.claude/skills'];
    for (const home of new Set([settings.sourceHome, path.resolve(os.homedir())])) {
      for (const relative of ['.codex', '.claude', '.claude.json', '.cursor', '.agents', '.config/codex', '.config/claude']) {
        denied.push(path.join(home, relative));
      }
    }
    const policy = { cwd: directories.cwd, writePaths: [directories.root], readPaths: [],
      denyReadPaths: denied.filter(Boolean), environment, network: true,
      ...(process.platform === 'linux' ? { networkDomains: getRoleNetworkDomains(settings, directories, environment) } : {}) };
    try {
      // Build the real policy before CLI preflight; unsupported installations must fail closed.
      const template = buildSandboxInvocation(settings.command, ['--help'], policy);
      const request = JSON.parse(Buffer.from(template.args[1], 'base64').toString('utf8'));
      return args => ({ ...template, args: [template.args[0], Buffer.from(JSON.stringify({ ...request,
        args: [...request.args.slice(0, -1), ...args] })).toString('base64')] });
    } catch { throw roleFailure('platform'); }
  }
  try { fs.accessSync('/usr/bin/sandbox-exec', fs.constants.X_OK); } catch { throw roleFailure('platform'); }
  let certificateLock;
  try {
    const cache = childProcess.execFileSync('/usr/bin/getconf', ['DARWIN_USER_CACHE_DIR'], {
      encoding: 'utf8', timeout: 5000, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', HOME: directories.home },
    }).trim();
    if (!path.isAbsolute(cache) || !fs.statSync(cache).isDirectory()) throw new Error();
    certificateLock = path.join(fs.realpathSync(cache), 'mds', 'mds.lock');
  } catch { throw roleFailure('sandbox'); }
  const denied = new Set();
  const homeDirectories = new Set([settings.sourceHome, path.resolve(os.homedir())]);
  for (const home of homeDirectories) {
    for (const relative of ['.codex', '.claude', '.claude.json', '.cursor', '.agents', '.config/codex', '.config/claude']) {
      denied.add(path.join(home, relative));
    }
  }
  for (const location of [...Object.values(sourceDirectories), settings.repoPath, path.resolve(__dirname, '..'),
    '/etc/codex', '/Library/Application Support/ClaudeCode', '/Library/Managed Preferences/com.anthropic.claudecode.plist',
    directories.codex + '/skills', directories.home + '/.agents', directories.home + '/.claude/skills']) {
    if (location) denied.add(path.resolve(location));
  }
  const parameters = ['-D', `ROLE_ROOT=${directories.root}`, '-D', `CERTIFICATE_LOCK=${certificateLock}`,
    '-D', 'SKILL_FILE_PATTERN=/[sS][kK][iI][lL][lL][.][mM][dD]$'];
  const filters = [];
  for (const location of [...denied]) denied.add(canonicalLocation(location));
  for (const [index, location] of [...denied].entries()) {
    parameters.push('-D', `DENY_${index}=${location}`);
    filters.push(`(subpath (param "DENY_${index}"))`);
  }
  // System runtime and certificate reads remain available. Private config/project reads
  // and every external write are denied by the real outer sandbox, not CLI promises.
  const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath (param "ROLE_ROOT")) ` +
    `(literal "/dev/null") (literal (param "CERTIFICATE_LOCK")))(deny file-read* ${filters.join(' ')} (regex (param "SKILL_FILE_PATTERN")))`;
  return args => ({ command: '/usr/bin/sandbox-exec', args: [...parameters, '-p', profile, settings.command, ...args] });
}

function containsNativeCodexTool(line) {
  let event;
  try { event = JSON.parse(line); } catch { return false; }
  return /^item\./.test(event?.type) && event.item && !['agent_message', 'reasoning'].includes(event.item.type);
}

function containsClaudeTool(value) {
  if (!value || typeof value !== 'object') return false;
  if (['tool_use', 'tool_result', 'server_tool_use'].includes(value.type)) return true;
  if (Array.isArray(value.permission_denials) && value.permission_denials.length) return true;
  return Object.values(value).some(entry => typeof entry === 'object' &&
    (Array.isArray(entry) ? entry.some(containsClaudeTool) : containsClaudeTool(entry)));
}

function requireHelpFlags(output, flags) {
  if (flags.some(flag => !new RegExp(`(^|[\\s,])${flag}(?=[\\s,=<\\[]|$)`, 'm').test(output))) {
    throw roleFailure('capabilities');
  }
}

/**
 * A role owns its temporary HOME until close(); callers must close in finally.
 * execute is spawn-compatible. Only a trusted test executor explicitly marked
 * execute.roleCliTestOnly = true may bypass the native wrapper; there is no fallback.
 * The host must validate stored-account availability before invoking this adapter:
 * childEnvironment supplies the key, but does not expose its provenance.
 */
async function createRoleModel(options = {}) {
  const settings = validateOptions(options);
  const testOnly = options.execute?.roleCliTestOnly === true;
  if (!testOnly && !['darwin', 'linux', 'win32'].includes(process.platform)) throw roleFailure('platform');
  if (options.signal?.aborted) throw roleFailure('canceled');
  const execute = options.execute || childProcess.spawn;
  const directories = createDirectories();
  const lifecycle = new AbortController();
  const processes = new Set();
  const secrets = new Set();
  let closePromise;
  let closed = false;
  let busy = false;
  let environment;
  let invocation;
  let model;
  let codexConfiguration;

  function emit(event) {
    try { options.onEvent?.({ ...event, provider: settings.provider }); } catch { /* Observers cannot break process cleanup. */ }
  }

  async function close() {
    if (closePromise) return closePromise;
    closed = true;
    lifecycle.abort();
    options.signal?.removeEventListener('abort', abortRole);
    closePromise = (async () => {
      await Promise.allSettled([...processes].map(process => process.finished));
      try { fs.rmSync(directories.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
      catch { throw roleFailure('cleanup'); }
      environment = null;
      secrets.clear();
    })();
    return closePromise;
  }

  function abortRole() { close().catch(() => {}); }

  function runProcess(args, input, requestSignal, phase) {
    const signals = [...new Set([options.signal, requestSignal, lifecycle.signal].filter(Boolean))];
    if (signals.some(signal => signal.aborted)) return Promise.reject(roleFailure('canceled'));
    let resolveFinished;
    const record = { finished: new Promise(resolve => { resolveFinished = resolve; }) };
    processes.add(record);
    return new Promise((resolve, reject) => {
      const stdout = [];
      const diagnostics = [];
      const decoder = new StringDecoder('utf8');
      let inspectionBuffer = '';
      let outputBytes = 0;
      let failure;
      let child;
      let pid = null;
      let settled = false;
      let timer;
      let forceTimer;

      function terminate(signal = 'SIGTERM') {
        if (!child) return;
        if (!testOnly && process.platform === 'win32') return terminateProcessTree(child, signal);
        if (!testOnly && Number.isInteger(pid) && pid > 0) {
          try { process.kill(-pid, signal); return; } catch { /* A failed spawn may not have a process group. */ }
        }
        try { child.kill(signal); } catch { /* Already exited. */ }
      }

      function stop(kind) {
        if (settled || failure) return;
        failure = roleFailure(kind);
        terminate();
        if (!settled) forceTimer = setTimeout(() => terminate('SIGKILL'), 250);
      }

      function abort() { stop('canceled'); }

      function finish(code = null, terminationSignal = null) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(forceTimer);
        for (const signal of signals) signal.removeEventListener('abort', abort);
        // Do not leave descendants alive after the CLI exits, even on its success path.
        if (!testOnly) terminate('SIGKILL');
        processes.delete(record);
        resolveFinished();
        emit({ type: 'process_finished', phase, pid, pgid: pid, code: Number.isInteger(code) ? code : null,
          signal: ['SIGTERM', 'SIGKILL', 'SIGINT'].includes(terminationSignal) ? terminationSignal : null,
          ...(failure ? { kind: failure.kind } : {}) });
        if (failure) reject(failure);
        else if (code !== 0) reject(roleFailure(classifyDiagnostic(Buffer.concat(diagnostics).toString('utf8'))));
        else resolve(Buffer.concat(stdout).toString('utf8'));
      }

      try {
        const wrapped = invocation(args);
        child = execute(wrapped.command, wrapped.args, { cwd: directories.cwd, env: { ...environment, ...wrapped.env },
          detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
          ...(testOnly ? { roleCliTestOnly: true } : {}) });
        pid = Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
        emit({ type: 'process_started', phase, pid, pgid: pid });
        child.once('error', error => {
          failure ||= roleFailure(['ENOENT', 'EACCES'].includes(error?.code) ? 'missing' : 'cli');
          finish();
        });
        child.once('close', finish);
        for (const [stream, capture] of [[child.stdout, true], [child.stderr, false]]) {
          stream.on('data', chunk => {
            if (settled || failure) return;
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            outputBytes += buffer.length;
            if (outputBytes > settings.maxOutputBytes) return stop('output');
            diagnostics.push(buffer);
            if (capture) stdout.push(buffer);
            if (capture && phase === 'model' && settings.provider === 'codex') {
              inspectionBuffer += decoder.write(buffer);
              const lines = inspectionBuffer.split(/\r?\n/);
              inspectionBuffer = lines.pop();
              if (lines.some(containsNativeCodexTool)) stop('tools');
            }
          });
          stream.once('error', () => stop('cli'));
        }
        child.stdin.once('error', () => stop('cli'));
        for (const signal of signals) signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => stop('timeout'), phase === 'preflight' ? Math.min(settings.timeoutMs, 8000) : settings.timeoutMs);
        if (signals.some(signal => signal.aborted)) abort();
        if (!failure && !settled) child.stdin.end(input);
      } catch {
        failure ||= roleFailure('missing');
        terminate('SIGKILL');
        finish();
      }
    });
  }

  try {
    environment = selectEnvironment(settings.provider, settings.source);
    const sourceDirectories = {
      codex: path.resolve(settings.sourceHome, process.env.CODEX_HOME || '.codex'),
      claude: path.resolve(settings.sourceHome, process.env.CLAUDE_CONFIG_DIR || '.claude'),
    };
    Object.assign(environment, { HOME: directories.home, CODEX_HOME: directories.codex, CLAUDE_CONFIG_DIR: directories.claude,
      XDG_CONFIG_HOME: directories.config, XDG_CACHE_HOME: directories.cache, XDG_DATA_HOME: directories.data,
      XDG_STATE_HOME: directories.state, TMPDIR: directories.tmp, TMP: directories.tmp, TEMP: directories.tmp,
      DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    });
    if (process.platform === 'win32') Object.assign(environment, { USERPROFILE: directories.home,
      APPDATA: directories.config, LOCALAPPDATA: directories.cache,
      HOMEDRIVE: path.parse(directories.home).root.slice(0, 2), HOMEPATH: directories.home.slice(2) });
    model = settings.provider === 'codex' ? prepareCodex(settings, directories, environment, secrets, sourceDirectories.codex) : settings.model;
    if (settings.provider === 'codex' && process.platform !== 'darwin' && !testOnly) {
      codexConfiguration = parse(fs.readFileSync(path.join(directories.codex, 'config.toml'), 'utf8'));
    }
    if (settings.provider === 'claude') prepareClaude(settings, directories, environment, secrets, sourceDirectories.claude);
    for (const name of authenticationNames[settings.provider]) {
      if (environment[name]) secrets.add(environment[name]);
    }
    invocation = testOnly ? args => ({ command: settings.command, args }) : sandboxInvocation(settings, directories, sourceDirectories, environment);
    const help = await runProcess(['--help'], '', undefined, 'preflight');
    if (settings.provider === 'codex') {
      requireHelpFlags(help, ['--config', '--sandbox', '--ask-for-approval']);
      const executionHelp = await runProcess(['exec', '--help'], '', undefined, 'preflight');
      requireHelpFlags(executionHelp, ['--skip-git-repo-check', '--ephemeral', '--json', '--model']);
    } else {
      requireHelpFlags(help, ['--print', '--output-format', '--tools', '--permission-mode', '--strict-mcp-config',
        '--mcp-config', '--disable-slash-commands', '--setting-sources', '--no-session-persistence',
        process.platform !== 'darwin' && !testOnly ? '--system-prompt-file' : '--system-prompt', '--settings', '--model']);
    }
    if (options.signal?.aborted) throw roleFailure('canceled');
    options.signal?.addEventListener('abort', abortRole, { once: true });
  } catch (error) {
    await close();
    throw error?.code?.startsWith('ROLE_CLI_') ? error : roleFailure('configuration');
  }

  return {
    async callModel({ instructions, input, signal } = {}) {
      validateSignal(signal);
      if (closed) throw roleFailure('closed');
      if (busy) throw roleFailure('busy');
      if (typeof instructions !== 'string' || typeof input !== 'string' ||
          Buffer.byteLength(instructions) > maximumConfigurationBytes || Buffer.byteLength(input) > 1024 * 1024) throw roleFailure('policy');
      busy = true;
      try {
        const instructionArguments = ['--system-prompt', instructions];
        if (settings.provider === 'claude' && process.platform !== 'darwin' && !testOnly) {
          const instructionFile = path.join(directories.root, `instructions-${require('node:crypto').randomUUID()}.txt`);
          writePrivateFile(instructionFile, instructions);
          instructionArguments.splice(0, 2, '--system-prompt-file', instructionFile);
        }
        const args = settings.provider === 'codex' ? buildCodexTextArguments([], instructions, model) :
          ['-p', '--output-format', 'json', '--tools', '', '--permission-mode', 'dontAsk', '--strict-mcp-config',
            '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands', '--setting-sources', '',
            '--no-session-persistence', '--settings', '{"disableAllHooks":true}',
            ...(model ? [`--model=${model}`] : []), ...instructionArguments];
        if (codexConfiguration) {
          // Native command-line limits are smaller than the approved instruction limit.
          // Rebuild only the private profile; never rewrite the user's CLI configuration.
          const temporary = path.join(directories.codex, `config-${require('node:crypto').randomUUID()}.toml`);
          writePrivateFile(temporary, stringify({ ...codexConfiguration, developer_instructions: instructions }));
          fs.renameSync(temporary, path.join(directories.codex, 'config.toml'));
          const instructionIndex = args.findIndex((argument, index) => argument === '-c' && args[index + 1]?.startsWith('developer_instructions='));
          if (instructionIndex < 0) throw roleFailure('policy');
          args.splice(instructionIndex, 2);
        }
        const output = await runProcess(args, input, signal, 'model');
        let text;
        try {
          if (settings.provider === 'codex') {
            if (output.split(/\r?\n/).some(containsNativeCodexTool)) throw roleFailure('tools');
            text = parseCodexReply(output);
          } else {
            const response = JSON.parse(output);
            if (containsClaudeTool(response)) throw roleFailure('tools');
            if (response?.is_error || response?.subtype !== 'success' || typeof response.result !== 'string' || !response.result.trim()) {
              const kind = classifyDiagnostic(output);
              throw roleFailure(kind === 'cli' ? 'response' : kind);
            }
            text = response.result.trim();
          }
        } catch (error) {
          const kind = classifyDiagnostic(output);
          throw error?.code?.startsWith('ROLE_CLI_') ? error : roleFailure(kind === 'cli' ? 'response' : kind);
        }
        if ([...secrets].some(secret => text.includes(secret))) throw roleFailure('secret');
        return { text };
      } catch (error) {
        await close();
        throw error?.code?.startsWith('ROLE_CLI_') ? error : roleFailure('cli');
      } finally { busy = false; }
    },
    close,
  };
}

async function runRoleText(options, execute) {
  const role = await createRoleModel({ ...options, ...(execute ? { execute } : {}) });
  try { return await role.callModel({ instructions: options.instructions, input: options.input, signal: options.signal }); }
  finally { await role.close(); }
}

module.exports = { createRoleModel, runRoleText };
