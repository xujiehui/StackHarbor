'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { childEnvironment } = require('./execution-policy');
const { executeFile } = require('./platform-process');
const { setTimeout: delay } = require('node:timers/promises');

const gibibyte = 1024 ** 3;

function readCpuTimes() {
  const cores = os.cpus();
  let idle = 0;
  let total = 0;
  for (const { times } of cores) {
    idle += times.idle;
    for (const value of Object.values(times)) total += value;
  }
  return { idle, total, cores: cores.length };
}

async function measureCpu() {
  const before = readCpuTimes();
  await delay(300);
  const after = readCpuTimes();
  const total = after.total - before.total;
  const idle = after.idle - before.idle;
  if (before.cores !== after.cores || total <= 0 || idle < 0 || idle > total) return null;
  return Math.round(100 * (1 - idle / total));
}

function runProbe(command, args, env = childEnvironment('diagnostics')) {
  return new Promise(resolve => {
    const options = { cwd: os.tmpdir(), env, timeout: 5000, maxBuffer: 65536, killSignal: 'SIGKILL' };
    executeFile(command, args, options, (error, stdout, stderr) => {
      resolve({ success: !error, output: `${stdout}\n${stderr}` });
    });
  });
}

async function readPower() {
  const power = { onBattery: null, batteryPercent: null, thermal: null };
  if (process.versions.electron) {
    const { powerMonitor } = require('electron');
    try { power.thermal = powerMonitor.getCurrentThermalState(); } catch { /* 系统不支持 */ }
    try { power.onBattery = powerMonitor.isOnBatteryPower(); } catch { /* 系统不支持 */ }
  }
  if (process.platform === 'darwin') {
    const result = await runProbe('/usr/bin/pmset', ['-g', 'batt']);
    if (result.success) {
      const percent = result.output.match(/\b(\d{1,3})%/);
      if (percent && Number(percent[1]) <= 100) power.batteryPercent = Number(percent[1]);
      if (/Battery Power/.test(result.output)) power.onBattery = true;
      else if (/AC Power/.test(result.output)) power.onBattery = false;
    }
  }
  return power;
}

function dispatchLimit(resources) {
  const { cpuPercent, freeMemory, freeDisk, thermal, onBattery, batteryPercent } = resources;
  const reasons = [];
  let limit = 3;
  function restrict(maximum, reason) {
    limit = Math.min(limit, maximum);
    reasons.push(reason);
  }
  if (cpuPercent >= 80) restrict(cpuPercent >= 95 ? 1 : 2, 'CPU 繁忙');
  if (freeMemory < 2 * gibibyte) restrict(freeMemory < gibibyte ? 1 : 2, '可用内存偏低');
  if (freeDisk !== null && freeDisk < 3 * gibibyte) {
    restrict(freeDisk < 100 * 1024 ** 2 ? 0 : freeDisk < gibibyte ? 1 : 2, '磁盘空间不足');
  }
  if (thermal === 'critical' || thermal === 'serious') restrict(thermal === 'critical' ? 0 : 1, '系统温度过高');
  if (onBattery && batteryPercent !== null && batteryPercent <= 20) restrict(batteryPercent <= 10 ? 0 : 1, '电池电量低');
  return { limit, reason: reasons.join('、') || '未检测到资源压力' };
}

async function sampleResources(engine) {
  const root = path.join(engine.userDataDir, 'worktrees');
  const [cpuPercent, disk, worktrees, power] = await Promise.all([
    measureCpu().catch(() => null),
    fs.statfs(root).catch(() => fs.statfs(engine.userDataDir)).catch(() => null),
    fs.readdir(root, { withFileTypes: true })
      .then(entries => entries.filter(entry => entry.isDirectory() && entry.name.startsWith('task-')).length)
      .catch(error => error.code === 'ENOENT' ? 0 : null),
    readPower(),
  ]);
  const resources = {
    cpuPercent, freeMemory: os.freemem(), totalMemory: os.totalmem(),
    freeDisk: disk ? disk.bavail * disk.bsize : null,
    processRss: process.memoryUsage().rss, activeRuns: engine.activeRuns.size, worktrees, ...power,
  };
  return { ...dispatchLimit(resources), ...resources };
}

async function canAccess(location, mode) {
  return fs.access(location, mode).then(() => true, () => false);
}

async function inspectDirectory(location) {
  try {
    if (!(await fs.stat(location)).isDirectory()) return '不是目录';
    const accessible = await canAccess(location, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    return accessible ? '可读写' : '权限不足';
  } catch (error) {
    return error.code === 'ENOENT' ? '尚未创建' : '无法访问';
  }
}

async function inspectTool(name, env) {
  const tool = { name, path: null, version: null, login: null };
  for (const directory of env.PATH.split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    const extensions = process.platform === 'win32' ? ['.exe', '.com', '.cmd', '.bat', ''] : [''];
    for (const extension of extensions) {
      const candidate = path.join(directory, `${name}${extension}`);
      if (await canAccess(candidate, fs.constants.X_OK)) {
        tool.path = candidate;
        break;
      }
    }
    if (tool.path) break;
  }
  if (!tool.path) return tool;
  // 只保留数字版本和登录枚举，原始输出可能包含账户、密钥或错误堆栈。
  const version = await runProbe(tool.path, ['--version'], env);
  if (version.success) tool.version = version.output.match(/\b\d{1,5}\.\d{1,5}\.\d{1,5}\b/)?.[0] ?? null;
  if (name === 'git') return tool;
  const args = name === 'claude' ? ['auth', 'status'] : ['login', 'status'];
  const status = await runProbe(tool.path, args, childEnvironment(name));
  tool.login = '登录状态未知';
  if (/"loggedIn"\s*:\s*false|not (?:logged|signed) in|未登录/i.test(status.output)) tool.login = '未登录';
  else if (status.success && /"loggedIn"\s*:\s*true|\blogged in\b|已登录/i.test(status.output)) tool.login = '已登录';
  return tool;
}

async function diagnose(engine) {
  const env = childEnvironment('diagnostics');
  const paths = { data: engine.userDataDir, worktrees: path.join(engine.userDataDir, 'worktrees'), temp: os.tmpdir() };
  const [resources, tools, directories, available] = await Promise.all([
    sampleResources(engine),
    Promise.all(['git', 'claude', 'codex'].map(name => inspectTool(name, env))),
    Promise.all(Object.entries(paths).map(async ([name, location]) => ({ name, path: location, status: await inspectDirectory(location) }))),
    process.versions.electron ? true : canAccess('/usr/bin/caffeinate', fs.constants.X_OK),
  ]);
  return {
    checkedAt: new Date().toISOString(),
    system: { platform: os.platform(), release: process.getSystemVersion?.() || os.release(), arch: os.arch(), node: process.versions.node, electron: process.versions.electron ?? null },
    resources, tools, directories, keepAwake: { available, active: engine.keepAwake.isActive() },
    isolation: require('./platform-sandbox').describePlatformIsolation(),
  };
}

module.exports = { diagnose, sampleResources };
