'use strict';

const childProcess = require('node:child_process');
const path = require('node:path');
const crossSpawn = require('cross-spawn');

function buildShellInvocation(script) {
  if (process.platform !== 'win32') return { command: '/bin/sh', args: ['-c', script] };
  return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${script}"`] };
}

function spawnCommand(command, args, options = {}) {
  if (process.platform !== 'win32') return childProcess.spawn(command, args, options);
  const isCommandShell = path.basename(command).toLowerCase() === 'cmd.exe' && args[0] === '/d';
  return crossSpawn(command, args, { windowsHide: true, ...options,
    ...(isCommandShell ? { windowsVerbatimArguments: true } : {}) });
}

function terminateProcessTree(child, signal = 'SIGTERM') {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    // Windows has no POSIX process groups; terminating only cmd.exe leaves its CLI children alive.
    const systemDirectory = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const terminator = childProcess.spawn(path.join(systemDirectory, 'taskkill.exe'),
      ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    terminator.once('error', () => { try { child.kill(signal); } catch { /* Already stopped. */ } });
    return;
  }
  try { process.kill(-child.pid, signal); }
  catch { try { child.kill(signal); } catch { /* Already stopped. */ } }
}

// Keep the execFile callback contract while supporting npm .cmd shims without shell interpolation.
function executeFile(command, args, options, callback) {
  if (process.platform !== 'win32') return childProcess.execFile(command, args, options, callback);
  // Own the timeout so Node cannot kill the root before taskkill has collected its descendants.
  const { timeout, killSignal, ...spawnOptions } = options;
  const child = spawnCommand(command, args, { ...spawnOptions, detached: false, stdio: ['pipe', 'pipe', 'pipe'] });
  const output = { stdout: [], stderr: [] };
  const sizes = { stdout: 0, stderr: 0 };
  const maximumBytes = options.maxBuffer ?? 1024 * 1024;
  let failure;
  let finished = false;
  let timer;

  function finish(error, code, signal) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (!error && code !== 0) error = Object.assign(new Error('CLI process failed'), { code, signal });
    callback(error, Buffer.concat(output.stdout).toString(options.encoding || 'utf8'),
      Buffer.concat(output.stderr).toString(options.encoding || 'utf8'));
  }

  for (const streamName of ['stdout', 'stderr']) {
    child[streamName].on('data', chunk => {
      if (finished || failure) return;
      const buffer = Buffer.from(chunk);
      const remainingBytes = maximumBytes - sizes[streamName];
      output[streamName].push(buffer.subarray(0, remainingBytes));
      sizes[streamName] += buffer.length;
      if (sizes[streamName] > maximumBytes) {
        failure = Object.assign(new Error('CLI output exceeded maxBuffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
        terminateProcessTree(child, 'SIGKILL');
      }
    });
  }
  child.once('error', error => finish(error));
  child.once('close', (code, signal) => finish(failure, code, signal));
  if (timeout > 0) {
    timer = setTimeout(() => {
      failure = Object.assign(new Error('CLI process timed out'), { killed: true, code: 'ETIMEDOUT' });
      terminateProcessTree(child, killSignal || 'SIGKILL');
    }, timeout);
  }
  return child;
}

function executeFileAsync(command, args, options) {
  return new Promise((resolve, reject) => {
    executeFile(command, args, options, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

module.exports = { buildShellInvocation, spawnCommand, executeFile, executeFileAsync, terminateProcessTree };
