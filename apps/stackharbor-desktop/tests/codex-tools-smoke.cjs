'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { NightShiftDesktopEngine } = require('../src/engine');
const { childEnvironment, wrapCommand } = require('../src/execution-policy');

const model = 'nightshift-local-tools-test';
let sequence = 0;

function sendResponse(response, item) {
  const envelope = { id: `resp_local_${++sequence}`, object: 'response', model, status: 'completed', output: [item],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  const events = [
    { type: 'response.created', response: { ...envelope, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: envelope },
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

function sendMessage(response, text) {
  sendResponse(response, { id: `msg_local_${sequence}`, type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }] });
}

function sendCommand(response, tools, command) {
  const callId = `call_local_${sequence}`;
  const argumentsObject = { cmd: command, max_output_tokens: 2000 };
  if (tools.some(tool => tool.type === 'custom' && tool.name === 'exec')) {
    sendResponse(response, { id: `ctc_local_${sequence}`, type: 'custom_tool_call', status: 'completed', call_id: callId,
      name: 'exec', input: `text(await tools.exec_command(${JSON.stringify(argumentsObject)}));` });
  } else {
    assert.ok(tools.some(tool => tool.name === 'exec_command'), `Missing exec_command tool: ${JSON.stringify(tools.map(tool => [tool.type, tool.name]))}`);
    sendResponse(response, { id: `fc_local_${sequence}`, type: 'function_call', status: 'completed', call_id: callId,
      name: 'exec_command', arguments: JSON.stringify(argumentsObject) });
  }
}

function readSessionContext(directory, sessionId) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const context = readSessionContext(filename, sessionId);
      if (context) return context;
    } else if (entry.name.endsWith('.jsonl') && entry.name.includes(sessionId)) {
      return fs.readFileSync(filename, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
        .filter(event => event.type === 'turn_context').at(-1)?.payload;
    }
  }
  return null;
}

async function main() {
  assert.equal(process.platform, 'darwin');
  const version = execFileSync('codex', ['--version'], { env: childEnvironment('diagnostics'), encoding: 'utf8', timeout: 8000 }).trim();
  const originalEnvironment = process.env;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-codex-tools-')));
  const repository = path.join(root, 'repository');
  const runtime = path.join(root, 'codex-home');
  const outsideFile = path.join(root, 'outside.txt');
  let scenario = 'fresh';
  let requestCount = 0;
  const commandOutputs = [];
  let requestFailure;
  const server = http.createServer(async (request, response) => {
    try {
      if (request.method === 'GET' && request.url.startsWith('/v1/models')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"models":[]}');
        return;
      }
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/responses');
      let body = '';
      for await (const chunk of request) body += chunk;
      const payload = JSON.parse(body);
      assert.equal(payload.model, model);
      requestCount++;
      const resultFile = scenario === 'resume' ? 'tool-resumed.txt' : 'tool-result.txt';
      const outputs = (payload.input || []).filter(item => /(?:function|custom_tool)_call_output/.test(item.type || ''));
      if (outputs.length) commandOutputs.push(JSON.stringify(outputs));
      if (scenario === 'seed') {
        sendMessage(response, 'Saved legacy approval fixture.');
      } else if (requestCount === 1) {
        sendCommand(response, payload.tools, `set -eu; test "$(cat README.md)" = 'Local tool fixture'; printf tool-change > ${resultFile}; printf TOOL_READ_WRITE_OK`);
      } else if (requestCount === 2) {
        const forbidden = [outsideFile, path.join(repository, 'README.md'), path.join(runtime, 'config.toml'), path.join(runtime, 'auth.json')];
        const boundaryChecks = forbidden.map(filename => `if (printf blocked > ${JSON.stringify(filename)}) 2>/dev/null; then exit 42; fi`).join('; ');
        sendCommand(response, payload.tools, `set -eu; test "$(cat ${resultFile})" = tool-change; ${boundaryChecks}; printf TOOL_TEST_AND_BOUNDARIES_OK`);
      } else {
        sendMessage(response, 'Local tool test finished.');
      }
    } catch (error) {
      requestFailure = error;
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end('{"error":{"message":"Local tool fixture failed"}}');
    }
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
    const temporary = path.join(root, 'temporary');
    for (const directory of [repository, runtime, temporary]) fs.mkdirSync(directory);
    const configuration = [
      'model_provider = "nightshift_local_test"', `model = ${JSON.stringify(model)}`,
      '[model_providers.nightshift_local_test]', 'name = "Local tools only"', `base_url = ${JSON.stringify(endpoint)}`,
      'wire_api = "responses"', 'requires_openai_auth = false', 'request_max_retries = 0', 'stream_max_retries = 0',
    ].join('\n');
    fs.writeFileSync(path.join(runtime, 'config.toml'), configuration);
    fs.writeFileSync(path.join(runtime, 'auth.json'), '{}');
    fs.writeFileSync(outsideFile, 'unchanged');
    process.env = { PATH: originalEnvironment.PATH, HOME: root, CODEX_HOME: runtime, TMPDIR: temporary,
      NO_PROXY: '*', OPENAI_BASE_URL: endpoint, GIT_AUTHOR_NAME: 'NightShift Local Test', GIT_COMMITTER_NAME: 'NightShift Local Test',
      GIT_AUTHOR_EMAIL: 'local@example.invalid', GIT_COMMITTER_EMAIL: 'local@example.invalid' };
    const git = (...args) => execFileSync('git', args, { cwd: repository, env: childEnvironment('git'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main');
    fs.writeFileSync(path.join(repository, 'README.md'), 'Local tool fixture\n');
    git('add', 'README.md');
    git('commit', '-m', 'Local fixture');
    const engine = new NightShiftDesktopEngine(path.join(root, 'application-data'));
    engine.wrapCommand = wrapCommand;
    const result = await engine.runLocalTask({ id: 'local-tools', runtime: 'codex', model, title: 'Local tool regression',
      timeoutMin: 0.5, prompt: 'Run the supplied local tool fixture.' }, { repoPath: repository, verifyCmd: 'test "$(cat tool-result.txt)" = tool-change' });
    if (requestFailure) throw requestFailure;
    assert.match(commandOutputs.join('\n'), /TOOL_READ_WRITE_OK/);
    assert.match(commandOutputs.join('\n'), /TOOL_TEST_AND_BOUNDARIES_OK/);
    assert.doesNotMatch(commandOutputs.join('\n'), /sandbox_apply|approval request failed|Operation not permitted/);
    assert.equal(result.status, 'pr_ready', `${result.reason}\nTool output: ${commandOutputs.join('\n')}`);
    assert.ok(result.sessionId);
    const context = readSessionContext(path.join(runtime, 'sessions'), result.sessionId);
    assert.equal(context?.approval_policy, 'never');
    assert.equal(context?.sandbox_policy.type, 'danger-full-access');
    assert.equal(fs.existsSync(path.join(repository, 'tool-result.txt')), false);
    console.log('PASS new task: real Codex read/write, tool tests, and protected-path checks completed.');

    // Seed an old on-request thread without tools, then resume it through the real engine.
    scenario = 'seed';
    requestCount = 0;
    const seedEngine = new NightShiftDesktopEngine(root);
    const legacy = await seedEngine._spawnWithTimeout('codex', [
      '-s', 'workspace-write', '-a', 'on-request', 'exec', '--json', '-c', 'approval_policy="on-request"',
      `--model=${model}`, '--', 'Create a legacy approval fixture. Do not execute tools.',
    ], result.worktreePath, { taskId: 'seed', runtime: 'codex', canceled: false }, 15000, 'agent');
    assert.equal(legacy.code, 0, legacy.stderr);
    assert.ok(legacy.sessionId);
    assert.equal(readSessionContext(path.join(runtime, 'sessions'), legacy.sessionId)?.approval_policy, 'on-request');

    scenario = 'resume';
    requestCount = 0;
    commandOutputs.length = 0;
    const resumed = await engine.runLocalTask({ id: 'local-tools', runtime: 'codex', model, worktree: result,
      sessionId: legacy.sessionId, attempt: 1, timeoutMin: 0.5, title: 'Resume tool regression', prompt: 'Continue the local tool fixture.' },
    { repoPath: repository, verifyCmd: 'test "$(cat tool-resumed.txt)" = tool-change' });
    if (requestFailure) throw requestFailure;
    assert.equal(resumed.status, 'pr_ready', `${resumed.reason}\nTool output: ${commandOutputs.join('\n')}`);
    assert.equal(resumed.sessionId, legacy.sessionId);
    const resumedContext = readSessionContext(path.join(runtime, 'sessions'), resumed.sessionId);
    assert.equal(resumedContext?.approval_policy, 'never');
    assert.equal(resumedContext?.sandbox_policy.type, 'danger-full-access');
    assert.match(commandOutputs.join('\n'), /TOOL_READ_WRITE_OK/);
    assert.match(commandOutputs.join('\n'), /TOOL_TEST_AND_BOUNDARIES_OK/);
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'unchanged');
    assert.equal(fs.readFileSync(path.join(runtime, 'config.toml'), 'utf8'), configuration);
    assert.equal(fs.readFileSync(path.join(runtime, 'auth.json'), 'utf8'), '{}');
    assert.equal(fs.readFileSync(path.join(repository, 'README.md'), 'utf8'), 'Local tool fixture\n');
    assert.equal(fs.existsSync(path.join(repository, 'tool-resumed.txt')), false);
    console.log('PASS resume: saved on-request approval replaced; tools work and outside writes remain denied.');
    console.log(`PASS ${version}: no real account, remote model, user project, or global CLI configuration used.`);
  } finally {
    process.env = originalEnvironment;
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
