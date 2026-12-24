'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fileSystem = require('node:fs');
const operatingSystem = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { buildShellInvocation, spawnCommand, executeFileAsync, terminateProcessTree } = require('../src/platform-process');

function createFixture(context) {
  const directory = fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), 'stackharbor process (fixture) '));
  context.after(() => fileSystem.rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  return directory;
}

test('native CLI arguments remain literal, including quotes and shell metacharacters', async () => {
  const argumentsList = ['plain', 'with spaces', 'quote"and\\slash', 'value%PATH%', 'a&b|c^<>!', '', 'multiple\nlines'];
  const result = await executeFileAsync(process.execPath,
    ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', ...argumentsList],
    { timeout: 10000, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(result.stdout), argumentsList);
});

test('trusted quality gates use the native shell', async () => {
  const invocation = buildShellInvocation('echo platform-shell');
  const result = await executeFileAsync(invocation.command, invocation.args, { timeout: 10000, encoding: 'utf8' });
  assert.equal(result.stdout.trim(), 'platform-shell');
});

test('CLI timeout and output limits return bounded failures', async () => {
  await assert.rejects(executeFileAsync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
    { timeout: 1000, encoding: 'utf8' }), error => error.killed === true);
  await assert.rejects(executeFileAsync(process.execPath, ['-e', 'process.stdout.write("x".repeat(8192))'],
    { timeout: 10000, maxBuffer: 64, encoding: 'utf8' }),
  error => error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && error.stdout.length <= 64);
});

test('Windows npm-style shims preserve prompt arguments without executing their contents',
  { skip: process.platform !== 'win32' }, async context => {
    const directory = createFixture(context);
    const script = path.join(directory, 'arguments.cjs');
    const shim = path.join(directory, 'fixture.cmd');
    const marker = path.join(directory, 'unexpected.txt');
    fileSystem.writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
    fileSystem.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    const argumentsList = ['with spaces', 'quote"and\\slash', '%PATH%', 'a&b|c^<>!', '', `& echo unsafe > "${marker}"`];
    const result = await executeFileAsync(shim, argumentsList, { cwd: directory, timeout: 10000, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(result.stdout), argumentsList);
    assert.equal(fileSystem.existsSync(marker), false);
    await assert.rejects(executeFileAsync(shim, ['unsafe\nargument'], { timeout: 10000 }), /line breaks/);
  });

test('stopping a process also stops its running descendants', { timeout: 15000 }, async context => {
  const directory = createFixture(context);
  const marker = path.join(directory, 'heartbeat');
  const descendant = `const fileSystem = require('node:fs'); setInterval(() => fileSystem.appendFileSync(${JSON.stringify(marker)}, '.'), 50);`;
  const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
  const child = spawnCommand(process.execPath, ['-e', parent], {
    detached: process.platform !== 'win32', stdio: 'ignore',
  });
  context.after(() => terminateProcessTree(child, 'SIGKILL'));
  const closed = once(child, 'close');
  for (let attempt = 0; attempt < 100 && !fileSystem.existsSync(marker); attempt++) await delay(50);
  assert.equal(fileSystem.existsSync(marker), true, 'descendant must have started');
  terminateProcessTree(child, 'SIGKILL');
  await closed;
  await delay(200);
  const sizeAfterStop = fileSystem.statSync(marker).size;
  await delay(300);
  assert.equal(fileSystem.statSync(marker).size, sizeAfterStop);
});
