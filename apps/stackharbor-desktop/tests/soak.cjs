'use strict';

// node tests/soak.cjs [--tasks 100..1000] [--8h]
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { createDispatchGuard } = require('../src/dispatch-guard');
const { loadState, saveState, listBackups } = require('../src/state-store');

const { values } = parseArgs({ options: {
  tasks: { type: 'string', default: '100' }, '8h': { type: 'boolean' },
} });
const count = Number(values.tasks);
assert(Number.isInteger(count) && count >= 100 && count <= 1000, '--tasks must be 100..1000');
const duration = values['8h'] ? 8 * 3600 * 1000 : 0;
const concurrency = 4;
const started = performance.now();
const children = new Set();
const attempts = new Set();
const initialRss = process.memoryUsage().rss;
let peakChildren = 0;

function report(stage) {
  const { rss, heapUsed } = process.memoryUsage();
  console.log(JSON.stringify({ stage, elapsedMs: Math.round(performance.now() - started),
    tasks: count, launched: attempts.size, peakChildren, childPids: [...children].map(child => child.pid),
    initialRss, rss, heapUsed, peakRssBytes: process.resourceUsage().maxRSS * 1024 }));
}

async function exercise(repoPath) {
  const config = { repoPath, providers: ['claude'] };
  const file = path.join(repoPath, 'state.json');
  const cli = path.join(repoPath, 'fake-cli.cjs');
  fs.writeFileSync(cli, `
    const [id, delay] = process.argv.slice(2);
    if (id === 'offline') {
      console.error('ENETUNREACH');
      process.exitCode = 75;
    } else if (id === 'interrupt') {
      console.log('ready');
      setTimeout(() => process.exit(1), 30000);
    } else setTimeout(() => console.log(id), Number(delay));
  `);

  let delay = 5;
  const engine = {
    async runLocalTask({ id }) {
      assert(!attempts.has(id), `unexpected replay: ${id}`);
      attempts.add(id);
      const child = spawn(process.execPath, [cli, id, String(delay)], {
        cwd: repoPath, env: { HOME: repoPath, TMPDIR: repoPath }, stdio: ['ignore', 'pipe', 'pipe'],
        timeout: delay + 30000, killSignal: 'SIGKILL',
      });
      children.add(child);
      peakChildren = Math.max(peakChildren, children.size);
      let output = '';
      let errorText = '';
      child.stdout.on('data', chunk => {
        output += chunk;
        if (id === 'interrupt' && output.includes('ready')) child.kill('SIGTERM');
      });
      child.stderr.on('data', chunk => { errorText += chunk; });
      const { code, signal } = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => {
          children.delete(child);
          resolve({ code, signal });
        });
      });
      assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
      if (id === 'interrupt') {
        assert.equal(signal, 'SIGTERM');
        throw new Error('interrupted');
      }
      if (id === 'offline') {
        assert.equal(code, 75);
        throw new Error(errorText.trim());
      }
      assert.equal(code, 0, errorText || signal);
      assert.equal(output.trim(), id);
    },
  };

  let guard = createDispatchGuard();
  guard.prepare(config);
  let queue = {
    shiftActive: true, maxConcurrency: concurrency,
    tasks: Array.from({ length: count }, (_, index) => ({
      id: ['offline', 'interrupt'][index] ?? `task-${index}`, provider: 'claude',
      status: 'queued',
    })),
  };
  function save() {
    const result = saveState(file, { version: 1, selectedRepo: repoPath,
      repositories: { [repoPath]: { repo: { repoPath }, queue } } });
    if (result.ok) guard.observeSave(loadState(file));
    return result;
  }
  function checkpoint() {
    const result = save();
    assert(result.ok, result.error);
  }
  function run(task) {
    return guard.run(engine, { id: task.id, runtime: task.provider }, config);
  }

  checkpoint();
  const [offline, interrupted] = queue.tasks;
  offline.status = 'running';
  // Block backup rotation after the temporary file has been written.
  fs.mkdirSync(`${file}.bak1`);
  assert.equal(save().ok, false);
  assert.equal(loadState(file).repositories[repoPath].queue.tasks[0].status, 'queued');
  assert(!fs.readdirSync(repoPath).some(name => name.includes('.tmp-')));
  await assert.rejects(run(offline), /尚未保存/);
  fs.rmdirSync(`${file}.bak1`);
  interrupted.status = 'running';
  checkpoint();
  await assert.rejects(run(offline), /^Error: ENETUNREACH$/);
  offline.status = 'failed';
  checkpoint();
  await assert.rejects(run(interrupted), /^Error: interrupted$/);
  guard.stop();
  await assert.rejects(run(interrupted), /尚未保存/);

  // Simulate a restart before the interrupted task's result was persisted.
  queue = loadState(file).repositories[repoPath].queue;
  assert.equal(queue.tasks[1].status, 'running');
  queue.tasks[1].status = 'interrupted';
  guard = createDispatchGuard();
  guard.prepare(config);
  checkpoint();
  await assert.rejects(run(queue.tasks[1]), /尚未保存/);

  const pending = queue.tasks.filter(task => task.status === 'queued');
  for (let offset = 0; offset < pending.length; offset += concurrency) {
    const batch = pending.slice(offset, offset + concurrency);
    for (const task of batch) task.status = 'running';
    const probe = pending[offset + concurrency];
    if (!offset) probe.status = 'running';
    checkpoint();
    const remainingBatches = Math.ceil((pending.length - offset) / concurrency);
    delay = Math.max(5, Math.ceil((duration - (performance.now() - started)) / remainingBatches));
    const running = batch.map(task => run(task));
    if (!offset) {
      running.push(assert.rejects(run(batch[0]), /重复分发任务/), assert.rejects(run(probe), /并发上限/));
      probe.status = 'queued';
    }
    await Promise.all(running);
    assert.equal(children.size, 0);
    for (const task of batch) task.status = 'completed';
    checkpoint();
  }
  queue.tasks[0].status = 'running';
  queue.shiftActive = false;
  checkpoint();
  await assert.rejects(run(queue.tasks[0]), /尚未保存/);
  queue.tasks[0].status = 'failed';
  queue.shiftActive = false;
  checkpoint();
  guard.stop();
  const saved = loadState(file).repositories[repoPath].queue;
  assert.deepEqual(saved, queue);
  assert.equal(saved.tasks.filter(task => task.status === 'completed').length, count - 2);
  assert.equal(listBackups(file).length, 3);
  assert.equal(attempts.size, count);
  assert.equal(peakChildren, concurrency);
  assert(performance.now() - started >= duration);
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-soak-'));
  const heartbeat = setInterval(() => report('running'), 60000);
  try {
    await exercise(directory);
    report('passed');
  } finally {
    clearInterval(heartbeat);
    await Promise.all([...children].map(child => new Promise(resolve => {
      child.once('close', resolve);
      child.kill('SIGKILL');
    })));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main().catch(error => {
  report('failed');
  console.error(error);
  process.exitCode = 1;
});
