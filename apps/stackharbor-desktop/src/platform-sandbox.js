'use strict';

const fileSystem = require('node:fs');
const operatingSystem = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { createRequire } = require('node:module');

const maximumInspectedEntries = 500000;
const linuxSandboxExecutable = '/usr/bin/bwrap';

function sandboxFailure(message) {
  return Object.assign(new Error(message), { code: 'SANDBOX_UNAVAILABLE' });
}

function isWithin(directory, candidate) {
  const relative = path.relative(directory, candidate);
  return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function canonicalLocation(location) {
  if (typeof location !== 'string' || !path.isAbsolute(location) || /[\x00-\x1f\x7f]/.test(location)) {
    throw sandboxFailure('隔离路径必须是有效的本机绝对路径。');
  }
  let ancestor = path.resolve(location);
  const suffix = [];
  while (!fileSystem.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw sandboxFailure('无法核验隔离路径。');
    suffix.unshift(path.basename(ancestor));
    ancestor = parent;
  }
  return path.join(fileSystem.realpathSync(ancestor), ...suffix);
}

function inspectWritableDirectory(directory) {
  const canonical = canonicalLocation(directory);
  const statistics = fileSystem.lstatSync(directory);
  if (!statistics.isDirectory() || statistics.isSymbolicLink() || canonical !== path.resolve(directory) ||
      canonical === path.parse(canonical).root || canonical === fileSystem.realpathSync(operatingSystem.homedir())) {
    throw sandboxFailure('不能将根目录、用户主目录或链接目录设为隔离写入范围。');
  }
  inspectTree(canonical, (filename, entryStatistics) => {
    if (entryStatistics.isFile() && entryStatistics.nlink !== 1) {
      throw sandboxFailure('隔离写入目录包含硬链接，已阻止可能的越界写入。');
    }
    if (!entryStatistics.isFile() && !entryStatistics.isDirectory() && !entryStatistics.isSymbolicLink()) {
      throw sandboxFailure('隔离写入目录包含设备或套接字，已阻止执行。');
    }
  });
  return canonical;
}

function inspectTree(root, inspect) {
  const pending = [root];
  let inspectedEntries = 0;
  while (pending.length) {
    const current = pending.pop();
    const statistics = fileSystem.lstatSync(current);
    if (++inspectedEntries > maximumInspectedEntries) throw sandboxFailure('隔离路径检查超出上限，请缩小运行目录。');
    inspect(current, statistics);
    if (statistics.isDirectory()) {
      for (const entry of fileSystem.readdirSync(current)) pending.push(path.join(current, entry));
    }
  }
}

function resolveHostExecutable(command, environment = process.env) {
  if (typeof command !== 'string' || !command || /[\x00-\x1f\x7f]/.test(command)) throw sandboxFailure('无效的隔离执行器。');
  const extensions = process.platform === 'win32' ? ['.exe', '.com', '.cmd', '.bat', ''] : [''];
  const candidates = path.isAbsolute(command) ? [command] : (environment.PATH || '').split(path.delimiter)
    .filter(directory => path.isAbsolute(directory))
    .flatMap(directory => extensions.map(extension => path.join(directory, `${command}${extension}`)));
  for (const candidate of candidates) {
    try {
      fileSystem.accessSync(candidate, fileSystem.constants.X_OK);
      if (fileSystem.statSync(candidate).isFile()) return fileSystem.realpathSync(candidate);
    } catch { /* Only an executable resolved from the host's allowlisted PATH is accepted. */ }
  }
  throw sandboxFailure('未找到受控执行所需的本机可执行文件，请检查安装和 PATH。');
}

function windowsHelperPath() {
  if (!['x64', 'arm64'].includes(process.arch)) throw sandboxFailure('当前 Windows 架构不支持原生隔离助手。');
  const filename = `stackharbor-helper-${process.arch}.exe`;
  const directory = process.versions.electron && process.resourcesPath && !process.defaultApp
    ? path.join(process.resourcesPath, 'native')
    : path.join(__dirname, '..', 'native', 'windows-helper', 'bin');
  const executable = path.join(directory, filename);
  try {
    const statistics = fileSystem.lstatSync(executable);
    if (!statistics.isFile() || statistics.isSymbolicLink() || statistics.nlink !== 1) throw new Error();
  } catch { throw sandboxFailure('Windows 原生隔离助手缺失，请重新构建或安装对应架构的应用。'); }
  return executable;
}

function prepareExecutable(command, args, environment) {
  const executable = resolveHostExecutable(command, environment);
  if (process.platform !== 'win32') {
    const descriptor = fileSystem.openSync(executable, 'r');
    const header = Buffer.alloc(256);
    let length;
    try { length = fileSystem.readSync(descriptor, header, 0, header.length, 0); }
    finally { fileSystem.closeSync(descriptor); }
    const nodeScript = /^#![^\r\n]*\bnode(?:\s|$)/.test(header.subarray(0, length).toString('utf8').split('\n')[0]);
    return { command: executable, args, ...(nodeScript ? { script: executable, packageRoots: collectRuntimePackages(executable) } : {}) };
  }
  if (!/\.(?:cmd|bat)$/i.test(executable)) return { command: executable, args };

  // Only known npm Node shims are interpreted. Arbitrary batch files remain unsupported here.
  const source = fileSystem.readFileSync(executable, 'utf8');
  const match = /["']?%dp0%[\\/]([^"'\r\n]+\.(?:js|cjs|mjs))["']?\s+%\*/i.exec(source) ||
    /"%~dp0[\\/]([^"\r\n]+\.(?:js|cjs|mjs))"\s+%\*/i.exec(source);
  if (!match || /[\r\n\0]/.test(match[1])) throw sandboxFailure('受控执行只支持本机程序或可核验的 npm Node 启动器。');
  const script = canonicalLocation(path.resolve(path.dirname(executable), match[1]));
  if (!fileSystem.statSync(script).isFile()) throw sandboxFailure('npm 启动器引用的 CLI 文件不可用。');
  const adjacentNode = path.join(path.dirname(executable), 'node.exe');
  const node = fileSystem.existsSync(adjacentNode) ? resolveHostExecutable(adjacentNode, environment) : resolveHostExecutable('node', environment);
  return { command: node, args: [script, ...args], script, packageRoots: collectRuntimePackages(script) };
}

function findRuntimePackage(filename) {
  let directory = path.dirname(filename);
  while (path.dirname(directory) !== directory) {
    if (fileSystem.existsSync(path.join(directory, 'package.json'))) return canonicalLocation(directory);
    directory = path.dirname(directory);
  }
  return path.dirname(filename);
}

function collectRuntimePackages(script) {
  const roots = new Set();
  const pending = [findRuntimePackage(script)];
  while (pending.length) {
    const directory = pending.pop();
    if (roots.has(directory)) continue;
    if (roots.size >= 128) throw sandboxFailure('CLI 运行依赖超过受控范围上限。');
    roots.add(directory);
    const manifestPath = path.join(directory, 'package.json');
    if (!fileSystem.existsSync(manifestPath)) continue;
    const statistics = fileSystem.lstatSync(manifestPath);
    if (!statistics.isFile() || statistics.isSymbolicLink() || statistics.size > 1024 * 1024) throw sandboxFailure('CLI 运行依赖描述不安全。');
    const manifest = JSON.parse(fileSystem.readFileSync(manifestPath, 'utf8'));
    const resolver = createRequire(manifestPath);
    const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies };
    for (const name of Object.keys(dependencies)) {
      if (!/^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/.test(name)) throw sandboxFailure('CLI 包含无法核验的运行依赖。');
      try {
        let entry;
        try { entry = resolver.resolve(`${name}/package.json`); }
        catch { entry = resolver.resolve(name); }
        pending.push(findRuntimePackage(entry));
      } catch {
        if (!Object.hasOwn(manifest.optionalDependencies || {}, name)) throw sandboxFailure('CLI 必需的运行依赖不可用。');
      }
    }
  }
  return [...roots];
}

function collectCommandToolchains(commandText, environment) {
  const roots = [];
  for (const tool of ['node', 'git', 'npm', 'pnpm', 'python', 'python3', 'go', 'cargo', 'rustc']) {
    if (!new RegExp(`(^|[^a-zA-Z0-9_.-])${tool}($|[^a-zA-Z0-9_.-])`, 'i').test(commandText)) continue;
    let executable;
    try { executable = prepareExecutable(tool, [], environment); }
    catch { continue; }
    const binaryDirectory = path.dirname(executable.command);
    let installationDirectory = binaryDirectory;
    if (tool === 'git') {
      installationDirectory = /^mingw(?:32|64)$/i.test(path.basename(path.dirname(binaryDirectory)))
        ? path.dirname(path.dirname(binaryDirectory)) : path.dirname(binaryDirectory);
    } else if (tool === 'go' && path.basename(binaryDirectory).toLowerCase() === 'bin') {
      installationDirectory = path.dirname(binaryDirectory);
    }
    roots.push(installationDirectory, ...(executable.packageRoots || []));
  }
  return roots;
}

function buildSandboxInvocation(command, args, policy) {
  if (!['linux', 'win32'].includes(process.platform)) throw sandboxFailure('当前系统没有可用的原生隔离适配器。');
  const environment = policy.environment || process.env;
  const executable = prepareExecutable(command, args, environment);
  const writePaths = [...new Set(policy.writePaths.map(inspectWritableDirectory))];
  const denyReadPaths = [...new Set((policy.denyReadPaths || []).flatMap(location => [path.resolve(location), canonicalLocation(location)]))];
  const readPaths = [...new Set([
    ...(policy.readPaths || []).filter(location => fileSystem.existsSync(location)).map(canonicalLocation),
    path.dirname(executable.command), ...(executable.packageRoots || []),
  ])];
  const implicitReadPaths = [path.dirname(executable.command), ...(executable.packageRoots || [])];
  if (process.platform === 'win32' && typeof policy.commandText === 'string') {
    const toolchainRoots = collectCommandToolchains(policy.commandText, environment);
    readPaths.push(...toolchainRoots);
    implicitReadPaths.push(...toolchainRoots);
  }
  if (process.platform === 'linux') {
    try {
      const nodeDirectory = path.dirname(resolveHostExecutable('node', environment));
      readPaths.push(nodeDirectory);
      implicitReadPaths.push(nodeDirectory);
    }
    catch { /* Native CLIs do not require a separate Node installation. */ }
  }
  if (implicitReadPaths.some(directory => directory === path.parse(directory).root || directory === fileSystem.realpathSync(operatingSystem.homedir()))) {
    throw sandboxFailure('CLI 必须安装在独立的运行目录，不能将磁盘根目录或整个用户主目录开放给角色。');
  }
  const workingDirectory = canonicalLocation(policy.cwd);
  if (![...writePaths, ...readPaths].some(directory => isWithin(directory, workingDirectory))) {
    throw sandboxFailure('工作目录不在已核验的隔离范围内。');
  }
  if (denyReadPaths.some(directory => isWithin(directory, executable.command) ||
      (executable.script && isWithin(directory, executable.script)) || isWithin(directory, workingDirectory))) {
    throw sandboxFailure('CLI 或工作目录与必须隐藏的项目、配置路径重叠，已阻止执行。');
  }
  if (writePaths.some(directory => denyReadPaths.some(denied => isWithin(denied, directory)))) {
    throw sandboxFailure('隔离写入范围与禁止读取范围重叠。');
  }
  const request = { command: executable.command, args: executable.args, cwd: workingDirectory,
    readPaths, writePaths, denyReadPaths, network: policy.network === true };
  if (process.platform === 'win32') {
    const helper = windowsHelperPath();
    const encoded = Buffer.from(JSON.stringify({ ...request, ...(policy.aclReceipt ? { aclReceipt: policy.aclReceipt } : {}) })).toString('base64');
    if (helper.length + encoded.length + 16 >= 32767) {
      throw Object.assign(new Error('本次隔离元数据超过 Windows 原生启动长度上限，已阻止执行。'), { code: 'SANDBOX_INPUT_LIMIT' });
    }
    return { command: helper, args: ['run', encoded], env: policy.environment };
  }
  return buildLinuxInvocation({ ...request, ...(policy.networkDomains ? { networkDomains: policy.networkDomains } : {}) }, policy.environment);
}

function buildLinuxInvocation(request, environment) {
  try { fileSystem.accessSync(linuxSandboxExecutable, fileSystem.constants.X_OK); }
  catch { throw sandboxFailure('Linux 受控执行需要 bubblewrap，请安装系统组件后重试；不会降级为裸执行。'); }
  return { command: process.execPath,
    args: [path.join(__dirname, 'linux-sandbox-runner.js'), Buffer.from(JSON.stringify(request)).toString('base64')],
    env: { ...environment, ELECTRON_RUN_AS_NODE: '1' } };
}

function runWindowsStorage(request) {
  const result = childProcess.spawnSync(windowsHelperPath(), ['storage'], {
    input: JSON.stringify({ expected: null, ...request }), encoding: 'utf8', timeout: 15000, windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: process.env.TEMP },
  });
  if (result.error) throw Object.assign(new Error('Windows 私有存储操作未完成，请核对状态后再重试。'), { code: 'TEAM_STORAGE_UNAVAILABLE' });
  let response;
  try { response = JSON.parse(result.status === 0 ? result.stdout : result.stderr); }
  catch { throw Object.assign(new Error('Windows 私有存储返回无效结果，原状态需要人工核对。'), { code: 'TEAM_STORAGE_UNAVAILABLE' }); }
  if (result.status !== 0) {
    const code = ['TEAM_UNSAFE_PATH', 'TEAM_CONFLICT', 'TEAM_BUSY', 'TEAM_DURABILITY_UNCERTAIN'].includes(response.code)
      ? response.code : 'TEAM_STORAGE_UNAVAILABLE';
    throw Object.assign(new Error('Windows 私有存储拒绝操作，请检查权限、并发保存或已提交状态。'),
      { code, ...(response.committed === true ? { committed: true } : {}) });
  }
  return response;
}

function describePlatformIsolation() {
  if (process.platform === 'darwin') return { backend: 'sandbox-exec', available: fileSystem.existsSync('/usr/bin/sandbox-exec'), verified: false };
  if (process.platform === 'linux') return { backend: 'bubblewrap', available: fileSystem.existsSync(linuxSandboxExecutable), verified: false };
  if (process.platform === 'win32') {
    try { windowsHelperPath(); return { backend: 'appcontainer-job', available: true, verified: false }; }
    catch { return { backend: 'appcontainer-job', available: false, verified: false }; }
  }
  return { backend: null, available: false, verified: false };
}

module.exports = { buildSandboxInvocation, resolveHostExecutable, canonicalLocation, inspectWritableDirectory,
  windowsHelperPath, runWindowsStorage, isWithin, describePlatformIsolation };
