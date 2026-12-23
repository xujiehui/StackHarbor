'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runRole } = require('../src/role-runtime');

function fixture(context) {
  const worktreePath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'role-runtime-')));
  fs.mkdirSync(path.join(worktreePath, 'src'));
  fs.writeFileSync(path.join(worktreePath, 'src', 'invoice.json'), '{"amount":1250,"currency":"USD","costUsd":17}');
  context.after(() => fs.rmSync(worktreePath, { recursive: true, force: true }));
  const policy = { repoPath: worktreePath, role: { id: 'builder', version: 2, kind: 'execute',
    instructions: 'Update the requested source file.', input: 'Task text', output: 'Describe the result.' },
    provider: 'codex', model: 'selected-model', grantVersion: 3,
    permissions: { read: true, write: true, commands: [] }, skills: [{ body: 'Preserve invoice amounts.' }], servers: [],
    account: { id: 'account-one', provider: 'codex', source: 'local' }, instructions: 'Use the granted role.' };
  const options = { policy, worktreePath, input: 'Change one source file.', checkAuthorization: () => true };
  return { worktreePath, policy, options };
}

function toolResponse(name, argumentsValue) {
  return JSON.stringify({ type: 'tool', name, arguments: argumentsValue });
}

function finalResponse(summary = 'Completed', severity) {
  return JSON.stringify({ type: 'final', summary, ...(severity === undefined ? {} : { severity }) });
}

test('a real multi-turn role reads and writes files through host tools, then returns a summary and artifacts', async context => {
  const state = fixture(context);
  const events = [];
  let calls = 0;
  let checks = 0;
  const responses = [toolResponse('list_files', { path: 'src' }), toolResponse('read_file', { path: 'src/invoice.json' }),
    toolResponse('write_file', { path: 'src/result.js', content: 'module.exports = 42;\n' }),
    toolResponse('read_file', { path: 'src/result.js' }), finalResponse('Created src/result.js; invoice amount remains $1,250.')];
  const result = await runRole({ ...state.options,
    checkAuthorization: async policy => { assert.equal(policy, state.policy); checks++; },
    onEvent: event => events.push(event),
    callModel: async request => {
      assert.equal(request.provider, 'codex');
      assert.equal(request.model, 'selected-model');
      assert.equal(request.policy, state.policy);
      assert.match(request.instructions, /Native CLI tools are disabled/);
      assert.match(request.instructions, /Preserve invoice amounts/);
      assert.ok(Buffer.byteLength(request.instructions) + Buffer.byteLength(request.input) <= 128 * 1024);
      const input = JSON.parse(request.input);
      assert.equal(input.task, state.options.input);
      if (calls === 2) assert.deepEqual(JSON.parse(input.history.at(-1).result.content), { amount: 1250, currency: 'USD', costUsd: 17 });
      if (calls === 4) assert.equal(input.history.at(-1).result.content, 'module.exports = 42;\n');
      const text = responses[calls++];
      return calls % 2 ? { text } : text;
    } });
  assert.equal(calls, 5);
  assert.ok(checks >= calls + 4);
  assert.deepEqual(result, { summary: 'Created src/result.js; invoice amount remains $1,250.', artifacts: ['src/result.js'] });
  assert.equal(fs.readFileSync(path.join(state.worktreePath, 'src', 'result.js'), 'utf8'), 'module.exports = 42;\n');
  assert.ok(events.some(event => event.type === 'role_tool' && event.tool === 'write_file' && event.status === 'completed'));
  assert.ok(events.every(event => ['role_tool', 'role_progress'].includes(event.type)));
  assert.doesNotMatch(JSON.stringify(events), /costUsd|invoice amount|module\.exports|\$1,250/);
});

test('a model cannot grant itself write access and denied tool requests are not retried', async context => {
  const state = fixture(context);
  state.policy.permissions.write = false;
  let calls = 0;
  await assert.rejects(runRole({ ...state.options, callModel: () => {
    calls++;
    return toolResponse('write_file', { path: 'src/blocked.js', content: 'model says this is authorized' });
  } }), { code: 'ROLE_PERMISSION_DENIED' });
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(path.join(state.worktreePath, 'src', 'blocked.js')), false);
  await assert.rejects(runRole({ ...state.options, callModel: () => JSON.stringify({
    type: 'tool', name: 'write_file', arguments: { path: 'src/blocked.js', content: 'blocked' }, authorization: true,
  }) }), { code: 'ROLE_INVALID_RESPONSE' });
});

test('review final results require a valid severity, independently of model prose', async context => {
  const state = fixture(context);
  state.policy.role.kind = 'review';
  for (const severity of ['none', 'low', 'medium', 'high', 'critical']) {
    const result = await runRole({ ...state.options, callModel: request => {
      assert.match(request.instructions, /Every final response must also contain/);
      return finalResponse('Reviewed the requested changes.', severity);
    } });
    assert.deepEqual(result, { summary: 'Reviewed the requested changes.', severity });
  }
  for (const severity of [undefined, 'safe', null, 1]) {
    await assert.rejects(runRole({ ...state.options, callModel: () => finalResponse('Severity none in prose is not a structured verdict.', severity) }), { code: 'ROLE_INVALID_RESPONSE' });
  }
});

test('invalid model structures fail after one call, without a permissive repair or an infinite retry loop', async context => {
  const state = fixture(context);
  const invalidResponses = ['not JSON', '```json\n{"type":"final","summary":"done"}\n```', '[]', 'null', '{}',
    JSON.stringify({ type: 'tool', name: 'shell', arguments: {} }),
    JSON.stringify({ type: 'tool', name: 'read_file', arguments: [] }),
    JSON.stringify({ type: 'final', summary: 'done', artifacts: ['outside'] }),
    JSON.stringify({ type: 'final', summary: 'done', costUsd: 1 }),
    finalResponse(''), finalResponse(' '), finalResponse('a'.repeat(16 * 1024 + 1)),
    finalResponse('\u4e2d'.repeat(6000)), { text: 42 }, { summary: 'not a model adapter response' }];
  for (const response of invalidResponses) {
    let calls = 0;
    await assert.rejects(runRole({ ...state.options, callModel: () => { calls++; return response; } }), { code: 'ROLE_INVALID_RESPONSE' });
    assert.equal(calls, 1);
  }
  await assert.rejects(runRole({ ...state.options, callModel: () => 'x'.repeat(64 * 1024 + 1) }), { code: 'ROLE_INVALID_RESPONSE' });
});

test('roles terminate at the configured turn limit without an extra model call', async context => {
  const state = fixture(context);
  let calls = 0;
  await assert.rejects(runRole({ ...state.options, maxTurns: 2, callModel: () => {
    calls++;
    return toolResponse('list_files', {});
  } }), { code: 'ROLE_TURN_LIMIT' });
  assert.equal(calls, 2);
});

test('authorization is rechecked for tools, for later turns, and before accepting a final result', async context => {
  const state = fixture(context);
  let authorized = true;
  let modelCalls = 0;
  const events = [];
  await assert.rejects(runRole({ ...state.options,
    checkAuthorization: async () => authorized,
    onEvent: event => { events.push(event); if (event.type === 'role_tool') authorized = false; },
    callModel: () => { modelCalls++; return toolResponse('write_file', { path: 'src/revoked.js', content: 'blocked' }); },
  }), { code: 'ROLE_AUTHORIZATION_REVOKED' });
  assert.equal(modelCalls, 1);
  assert.equal(fs.existsSync(path.join(state.worktreePath, 'src', 'revoked.js')), false);
  assert.equal(events.filter(event => event.status === 'completed').length, 0);
  authorized = true;
  await assert.rejects(runRole({ ...state.options, checkAuthorization: () => authorized,
    onEvent: event => { if (event.type === 'role_tool' && event.status === 'completed') authorized = false; },
    callModel: () => toolResponse('list_files', {}),
  }), { code: 'ROLE_AUTHORIZATION_REVOKED' });
  authorized = true;
  await assert.rejects(runRole({ ...state.options, checkAuthorization: () => authorized,
    callModel: () => { authorized = false; return finalResponse(); },
  }), { code: 'ROLE_AUTHORIZATION_REVOKED' });
});

test('cancellation before execution or during the model request never executes a late tool response', async context => {
  const state = fixture(context);
  const alreadyCancelled = new AbortController();
  alreadyCancelled.abort();
  let calls = 0;
  await assert.rejects(runRole({ ...state.options, signal: alreadyCancelled.signal, callModel: () => { calls++; } }), { name: 'AbortError' });
  assert.equal(calls, 0);
  const controller = new AbortController();
  let started;
  let finishModel;
  const modelStarted = new Promise(resolve => { started = resolve; });
  const running = runRole({ ...state.options, signal: controller.signal, callModel: request => {
    calls++;
    assert.equal(request.signal, controller.signal);
    started();
    return new Promise(resolve => { finishModel = resolve; });
  } });
  await modelStarted;
  controller.abort();
  await assert.rejects(running, { name: 'AbortError' });
  finishModel(toolResponse('write_file', { path: 'src/late.js', content: 'must not run' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(path.join(state.worktreePath, 'src', 'late.js')), false);
});

test('cancellation during an asynchronous authorization check does not wait for it or start the model', async context => {
  const state = fixture(context);
  const controller = new AbortController();
  let started;
  let calls = 0;
  const checking = new Promise(resolve => { started = resolve; });
  const running = runRole({ ...state.options, signal: controller.signal,
    checkAuthorization: () => { started(); return new Promise(() => {}); },
    callModel: () => { calls++; return finalResponse(); },
  });
  await checking;
  controller.abort();
  await assert.rejects(running, { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('large tool results and accumulated history stay within a 128 KiB total model context', async context => {
  const state = fixture(context);
  fs.writeFileSync(path.join(state.worktreePath, 'src', 'large.txt'), 'a'.repeat(100 * 1024));
  let calls = 0;
  let sawTruncatedHistory = false;
  const result = await runRole({ ...state.options, callModel: request => {
    calls++;
    assert.ok(Buffer.byteLength(request.instructions) + Buffer.byteLength(request.input) + 64 * 1024 <= 128 * 1024);
    const input = JSON.parse(request.input);
    if (input.history.length) {
      assert.equal(input.history.at(-1).result.truncated, true);
      assert.ok(Buffer.byteLength(JSON.stringify(input.history.at(-1).result)) <= 32 * 1024);
    }
    sawTruncatedHistory ||= input.historyTruncated;
    return calls === 14 ? finalResponse('Finished within the bounded context.') : toolResponse('read_file', { path: 'src/large.txt' });
  } });
  assert.equal(result.summary, 'Finished within the bounded context.');
  assert.equal(calls, 14);
  assert.equal(sawTruncatedHistory, true);
});

test('oversized instructions and initial inputs fail before calling the model', async context => {
  const state = fixture(context);
  let calls = 0;
  const callModel = () => { calls++; return finalResponse(); };
  await assert.rejects(runRole({ ...state.options, input: 'a'.repeat(128 * 1024), callModel }), { code: 'ROLE_CONTEXT_LIMIT' });
  state.policy.skills = [{ body: 'a'.repeat(128 * 1024) }];
  await assert.rejects(runRole({ ...state.options, callModel }), { code: 'ROLE_CONTEXT_LIMIT' });
  assert.equal(calls, 0);
});

test('events never include raw secrets, model prose, tool data, or fees while business amounts survive in summaries', async context => {
  const state = fixture(context);
  const events = [];
  const secret = 'sk-very-private-value-1234567890';
  let calls = 0;
  const result = await runRole({ ...state.options, input: `Task with api_key=${secret}`,
    onEvent: event => events.push(event),
    callModel: () => ++calls === 1 ? toolResponse('read_file', { path: 'src/invoice.json' })
      : finalResponse(`Business invoice amount $1,250.00. api_key=${secret}`),
  });
  assert.match(result.summary, /\$1,250\.00/);
  assert.ok(!result.summary.includes(secret));
  const eventText = JSON.stringify(events);
  assert.ok(!eventText.includes(secret));
  assert.doesNotMatch(eventText, /invoice|1250|costUsd|api_key|1,250/);
  assert.ok(events.every(event => Object.keys(event).every(name => ['type', 'message', 'turn', 'tool', 'status', 'completed'].includes(name))));
});
