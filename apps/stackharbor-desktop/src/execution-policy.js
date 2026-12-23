'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { randomUUID } = require('node:crypto');

const credentials = new Map();
const providers = ['claude', 'codex'];
const restricted = ['verify', 'baseline', 'agent', 'review'];
const common = [
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'CI', 'NO_COLOR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE',
];

function safeStorage() {
  try {
    const storage = process.platform === 'darwin' && require('electron').safeStorage;
    if (storage && storage.isEncryptionAvailable()) return storage;
  } catch { /* Electron may not be installed in CLI-only environments. */ }
  throw new Error('macOS 钥匙串或 Electron safeStorage 不可用，无法安全存取凭据');
}

function initializeCredentials(userDataDir) {
  credentials.clear();
  const loaded = new Map();
  for (const provider of providers) {
    const file = path.join(userDataDir, `${provider}.enc`);
    if (!fs.existsSync(file)) continue;
    const storage = safeStorage();
    try {
      const record = JSON.parse(storage.decryptString(fs.readFileSync(file)));
      if (record.provider !== provider || typeof record.value !== 'string' || !record.value) throw new Error();
      loaded.set(provider, record.value);
    } catch { throw new Error(`${provider} 凭据读取失败，请重新设置`); }
  }
  for (const [provider, value] of loaded) credentials.set(provider, value);
}

function configureCredentials(userDataDir, provider, value) {
  if (!providers.includes(provider) || typeof value !== 'string' || value.length > 16384 || /[\0\r\n]/.test(value) || (value && !value.trim())) {
    throw new Error('无效的 CLI 或凭据');
  }
  const storage = safeStorage();
  const file = path.join(userDataDir, `${provider}.enc`);
  if (!value) {
    fs.rmSync(file, { force: true });
    credentials.delete(provider);
    return;
  }
  const temporary = `${file}.${randomUUID()}`;
  try {
    const encrypted = storage.encryptString(JSON.stringify({ provider, value }));
    fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, encrypted, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
    credentials.set(provider, value);
  } catch {
    fs.rmSync(temporary, { force: true });
    throw new Error(`${provider} 凭据加密保存失败`);
  }
}

function configureToolCredential(userDataDir, serverId, value, endpoint) {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(serverId) || typeof value !== 'string' ||
      value.length > 16384 || /[\0\r\n]/.test(value) || (value && !value.trim())) throw new Error('无效的 MCP 凭据。');
  if (typeof endpoint !== 'string' || !endpoint) throw new Error('MCP 凭据必须绑定已保存的服务器地址。');
  const filename = path.join(userDataDir, `mcp-${serverId}.enc`);
  if (!value) { fs.rmSync(filename, { force: true }); return; }
  const temporary = `${filename}.${randomUUID()}`;
  try {
    fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    const encrypted = safeStorage().encryptString(JSON.stringify({ serverId, endpoint, value }));
    fs.writeFileSync(temporary, encrypted, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, filename);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function readToolCredential(userDataDir, serverId, endpoint) {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(serverId)) throw new Error('未知 MCP 服务器。');
  const filename = path.join(userDataDir, `mcp-${serverId}.enc`);
  const statistics = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (!statistics) return '';
  if (!statistics.isFile() || statistics.nlink !== 1 || statistics.size > 65536 || (statistics.mode & 0o077)) throw new Error('MCP 凭据存储不安全。');
  const descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const record = JSON.parse(safeStorage().decryptString(fs.readFileSync(descriptor)));
    if (record.serverId !== serverId || record.endpoint !== endpoint || typeof record.value !== 'string' || /[\0\r\n]/.test(record.value)) throw new Error();
    return record.value;
  } catch { throw new Error('MCP 凭据读取失败，请重新设置。'); }
  finally { fs.closeSync(descriptor); }
}

function temporaryRoot() {
  return path.join(os.tmpdir(), `nightshift-${process.getuid()}`);
}

function getMacOsCertificateLock() {
  try {
    const directory = childProcess.execFileSync('/usr/bin/getconf', ['DARWIN_USER_CACHE_DIR'], {
      encoding: 'utf8', timeout: 5000, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'ignore'],
      env: childEnvironment('diagnostics'),
    }).trim();
    if (!path.isAbsolute(directory)) throw new Error();
    const cacheDirectory = fs.realpathSync(directory);
    if (!fs.statSync(cacheDirectory).isDirectory()) throw new Error();
    return path.join(cacheDirectory, 'mds', 'mds.lock');
  } catch {
    throw new Error('无法定位 macOS 证书服务锁文件，已阻止启动，请检查系统用户缓存目录。');
  }
}

// Pass the actual provider for agent/review; an unspecified provider gets no API keys.
function childEnvironment(phase, provider = phase, credentialSource = 'default') {
  const names = [...common];
  if (phase === 'git' || phase === 'publish') {
    names.push('GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'SSH_AUTH_SOCK');
  }
  if (phase === 'publish') names.push('GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_CONFIG_DIR');
  const cli = ['agent', 'review', 'claude', 'codex'].includes(phase) ? provider : null;
  if (cli === 'claude') names.push('CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN');
  if (cli === 'codex') names.push('CODEX_HOME', 'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'CODEX_API_KEY');
  const env = Object.create(null);
  for (const name of names) if (process.env[name] !== undefined) env[name] = process.env[name];
  env.PATH = [process.env.PATH, path.join(os.homedir(), '.local/bin'), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'].filter(Boolean).join(path.delimiter);
  if (credentialSource === 'stored' && !credentials.has(cli)) throw new Error('未配置所选的安全存储凭据。');
  if (credentialSource !== 'cli' && credentials.has(cli)) {
    if (cli === 'claude') {
      delete env.ANTHROPIC_AUTH_TOKEN;
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
      env.ANTHROPIC_API_KEY = credentials.get(cli);
    } else {
      env.CODEX_API_KEY = env.OPENAI_API_KEY = credentials.get(cli);
    }
  }
  if (process.platform === 'darwin' && restricted.includes(phase)) {
    const root = temporaryRoot();
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('NightShift 临时目录权限不安全');
    env.TMPDIR = env.TMP = env.TEMP = root;
  }
  return env;
}

function useExternalCodexSandbox(args) {
  const commandIndex = args.indexOf('exec');
  if (commandIndex < 0) return args;
  const invocation = [];
  for (let index = 0; index < commandIndex; index++) {
    const argument = args[index];
    if (['-s', '--sandbox', '-a', '--ask-for-approval'].includes(argument)) index++;
    else if (!argument.startsWith('--sandbox=') && !argument.startsWith('--ask-for-approval=')) invocation.push(argument);
  }
  const commandArguments = args.slice(commandIndex);
  const promptIndex = commandArguments.indexOf('--');
  const resumeIndex = commandArguments.indexOf('resume');
  const optionsIndex = resumeIndex > 0 && (promptIndex < 0 || resumeIndex < promptIndex) ? resumeIndex + 1 : 1;
  // Apply at exec/resume level: top-level flags do not reliably replace saved thread permissions.
  commandArguments.splice(optionsIndex, 0, '--dangerously-bypass-approvals-and-sandbox', '-c', 'approval_policy="never"');
  return [...invocation, ...commandArguments];
}

function wrapCommand(command, args, cwd, phase) {
  if (process.platform !== 'darwin' || !restricted.includes(phase)) return { command, args };
  const sandbox = '/usr/bin/sandbox-exec';
  try { fs.accessSync(sandbox, fs.constants.X_OK); }
  catch { throw new Error('macOS sandbox-exec 不可用，已阻止未隔离的任务执行'); }
  const worktree = fs.realpathSync(cwd);
  const home = fs.realpathSync(os.homedir());
  if (worktree === '/' || worktree === home) throw new Error('无效的 Worktree 路径');
  const parameters = [];
  const rules = [];
  let commandArguments = args;
  function allow(location, filter = 'subpath') {
    const name = `PATH_${rules.length}`;
    parameters.push('-D', `${name}=${location}`);
    rules.push(`(${filter} (param "${name}"))`);
  }
  allow(worktree);
  allow(path.join(fs.realpathSync(os.tmpdir()), path.basename(temporaryRoot())));
  allow('/dev/null', 'literal');
  // Git may refresh its index. Never grant the entire shared .git directory.
  const pointer = path.join(worktree, '.git');
  if (fs.lstatSync(pointer, { throwIfNoEntry: false })?.isFile()) {
    const match = /^gitdir: (.+)\n?$/.exec(fs.readFileSync(pointer, 'utf8'));
    if (!match) throw new Error('Worktree Git 元数据无效');
    const metadata = fs.realpathSync(path.resolve(worktree, match[1]));
    if (path.basename(path.dirname(metadata)) !== 'worktrees' ||
        fs.readFileSync(path.join(metadata, 'gitdir'), 'utf8').trimEnd() !== pointer) throw new Error('Worktree Git 元数据不匹配');
    for (const name of ['index', 'index.lock']) allow(path.join(metadata, name), 'literal');
  }
  if (phase === 'agent' || phase === 'review') {
    const codex = path.basename(command).startsWith('codex');
    const directory = codex ? process.env.CODEX_HOME || '.codex' : process.env.CLAUDE_CONFIG_DIR || '.claude';
    const configuredRuntime = path.resolve(home, directory);
    const runtime = codex && fs.existsSync(configuredRuntime) ? fs.realpathSync(configuredRuntime) : configuredRuntime;
    const folders = codex ? ['sessions', 'log', 'tmp', '.tmp', 'thread-writer-locks', 'shell_snapshots', 'cache'] : ['projects', 'debug', 'todos', 'session-env', 'shell-snapshots', 'telemetry', 'cache'];
    for (const folder of folders) allow(path.join(runtime, folder));
    if (codex) {
      // Newer Codex initializes versioned SQLite state in CODEX_HOME, outside its session folders.
      // Match only runtime databases and sidecars, never config, credentials or the whole directory.
      const escapedRuntime = runtime.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      allow(`^${escapedRuntime}/(state|logs|goals|memories|queue|thread_history)_[0-9]+\\.sqlite(-(wal|shm|journal))?$`, 'regex');
      for (const filename of ['installation_id', '.sandbox_migration', 'models_cache.json', '.sqlite-maintenance.lock']) {
        allow(path.join(runtime, filename), 'literal');
      }
      // First-run bundled skills are CLI-managed; user-installed skills remain read-only.
      allow(path.join(runtime, 'skills'), 'literal');
      allow(path.join(runtime, 'skills', '.system'));
      // macOS Security.framework needs this lock during TLS certificate validation.
      allow(getMacOsCertificateLock(), 'literal');
      // The mandatory wrapper below remains the sandbox for Codex and all its tool children.
      if (phase === 'agent') commandArguments = useExternalCodexSandbox(args);
    }
  }
  const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* ${rules.join(' ')})`;
  return { command: sandbox, args: [...parameters, '-p', profile, command, ...commandArguments] };
}

module.exports = { childEnvironment, configureCredentials, initializeCredentials, wrapCommand,
  hasStoredCredential: provider => credentials.has(provider), configureToolCredential, readToolCredential };
