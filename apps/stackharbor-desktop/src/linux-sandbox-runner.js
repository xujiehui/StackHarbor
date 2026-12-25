'use strict';

const fileSystem = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { inspectWritableDirectory, canonicalLocation } = require('./platform-sandbox');

function quoteShellArgument(value) {
  if (typeof value !== 'string' || value.includes('\0')) throw new Error('Invalid sandbox argument.');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function createNamespaceWrapper(writePaths) {
  const parent = `/tmp/stackharbor-sandbox-host-${process.getuid()}`;
  if (writePaths.some(directory => directory === parent || parent.startsWith(`${directory}/`))) {
    throw new Error('Sandbox runtime must be outside writable scopes.');
  }
  fileSystem.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const statistics = fileSystem.lstatSync(parent);
  if (!statistics.isDirectory() || statistics.isSymbolicLink() || statistics.uid !== process.getuid() || (statistics.mode & 0o077)) {
    throw new Error('Unsafe host sandbox runtime directory.');
  }
  const directory = fileSystem.mkdtempSync(path.join(parent, 'invocation-'));
  const executable = path.join(directory, 'bwrap');
  fileSystem.writeFileSync(executable, '#!/bin/sh\nexec /usr/bin/bwrap --unshare-ipc --unshare-uts "$@"\n', { flag: 'wx', mode: 0o700 });
  return { directory, executable };
}

async function run() {
  if (process.platform !== 'linux') throw new Error('Linux sandbox required.');
  const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
  if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 12)) throw new Error('Node 22.12 or newer is required.');
  const request = JSON.parse(Buffer.from(process.argv[2] || '', 'base64').toString('utf8'));
  if (!path.isAbsolute(request.command) || !Array.isArray(request.args) || !Array.isArray(request.writePaths) ||
      !Array.isArray(request.readPaths) || !Array.isArray(request.denyReadPaths) || typeof request.network !== 'boolean') {
    throw new Error('Invalid sandbox request.');
  }
  const writePaths = request.writePaths.map(inspectWritableDirectory);
  const readPaths = request.readPaths.map(canonicalLocation);
  const denyReadPaths = request.denyReadPaths.map(canonicalLocation);
  const cwd = canonicalLocation(request.cwd);
  const literal = location => ({ path: location, literal: true });
  const packageDirectory = path.dirname(require.resolve('@anthropic-ai/sandbox-runtime/package.json'))
    .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  const seccompExecutable = path.join(packageDirectory, 'vendor', 'seccomp', process.arch, 'apply-seccomp');
  fileSystem.accessSync(seccompExecutable, fileSystem.constants.X_OK);
  const restrictedNetwork = Array.isArray(request.networkDomains);
  const systemReadPaths = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/ssl', '/etc/pki', '/etc/ca-certificates',
    '/etc/ld.so.cache', '/etc/nsswitch.conf', '/etc/hosts', '/etc/resolv.conf', '/etc/passwd', '/etc/group', '/etc/localtime', '/tmp'];
  const config = {
    filesystem: {
      default: 'deny',
      denyRead: [literal('/'), ...denyReadPaths.map(literal), '**/[sS][kK][iI][lL][lL].[mM][dD]'],
      allowRead: [...new Set([...readPaths, ...writePaths, seccompExecutable,
        ...systemReadPaths.filter(location => fileSystem.existsSync(location))])].map(literal),
      allowWrite: writePaths.map(literal),
      // Override the runtime's shared convenience directories; only this invocation's roots are writable.
      denyWrite: ['/tmp/claude', '/private/tmp/claude'].map(literal),
      allowGitConfig: true,
    },
    network: {
      allowedDomains: request.network && restrictedNetwork ? request.networkDomains : [],
      deniedDomains: [], strictAllowlist: restrictedNetwork || !request.network,
      allowUnixSockets: [], allowAllUnixSockets: false, allowLocalBinding: false,
      parentProxy: {
        http: process.env.HTTP_PROXY || process.env.http_proxy,
        https: process.env.HTTPS_PROXY || process.env.https_proxy,
        noProxy: process.env.NO_PROXY || process.env.no_proxy,
      },
    },
    bwrapPath: '/usr/bin/bwrap', socatPath: '/usr/bin/socat',
    seccomp: { applyPath: seccompExecutable },
    enableWeakerNestedSandbox: false, allowNestedUserNamespaces: false,
    git: { safeDirectories: [cwd, ...writePaths] },
  };
  const controller = new AbortController();
  let manager;
  let child;
  let forceTimer;
  let namespaceWrapper;
  let interrupted = false;
  const stop = () => {
    interrupted = true;
    controller.abort();
    child?.kill('SIGTERM');
    forceTimer ||= setTimeout(() => child?.kill('SIGKILL'), 750);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    const runtime = await import('@anthropic-ai/sandbox-runtime');
    manager = runtime.SandboxManager;
    namespaceWrapper = createNamespaceWrapper(writePaths);
    config.bwrapPath = namespaceWrapper.executable;
    const authorizeConnection = request.network && !restrictedNetwork ? async () => true : undefined;
    await manager.initialize(config, authorizeConnection, false);
    const dependencies = await manager.checkDependenciesAsync({ command: '/usr/bin/rg' });
    // A warning about missing seccomp is a lost Unix-socket boundary, not an optional convenience.
    if (dependencies.errors.length || dependencies.warnings.length) throw new Error('Incomplete Linux sandbox dependencies.');
    if (!manager.isSandboxingEnabled() || controller.signal.aborted) throw new Error('Sandbox initialization failed.');
    const command = [request.command, ...request.args].map(quoteShellArgument).join(' ');
    const wrapped = await manager.wrapWithSandboxArgv(command, '/bin/sh', config, controller.signal, cwd);
    if (!wrapped.argv?.length || controller.signal.aborted) throw new Error('Sandbox wrapping failed.');
    const environment = { ...process.env, ...wrapped.env };
    // The wrapper starts a shell before the seccomp helper. Do not let shell
    // startup files execute outside the helper's namespace and restrictions.
    delete environment.BASH_ENV;
    delete environment.ENV;
    delete environment.ZDOTDIR;
    delete environment.ELECTRON_RUN_AS_NODE;
    delete environment.NODE_OPTIONS;
    delete environment.NODE_PATH;
    delete environment.SSH_AUTH_SOCK;
    delete environment.DBUS_SESSION_BUS_ADDRESS;
    child = spawn(wrapped.argv[0], wrapped.argv.slice(1), { cwd, env: environment, stdio: 'inherit' });
    const [code, signal] = await once(child, 'close');
    process.exitCode = interrupted || signal ? 130 : code ?? 1;
  } finally {
    clearTimeout(forceTimer);
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'close').catch(() => {});
    }
    if (manager) await manager.reset();
    if (namespaceWrapper) fileSystem.rmSync(namespaceWrapper.directory, { recursive: true, force: true });
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  }
}

run().catch(() => {
  // Do not echo a generated command, credential, proxy URL, or source configuration.
  console.error('Linux 原生隔离未能建立或完成。请检查 Node 22.12+、bubblewrap、socat、ripgrep、seccomp 和用户命名空间；未降级执行。');
  process.exitCode = 126;
});
