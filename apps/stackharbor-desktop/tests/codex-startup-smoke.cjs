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
const { buildCodexTextArguments, parseCodexReply } = require('../src/text-cli');

const model = 'nightshift-local-startup-test';
const reply = 'NIGHTSHIFT_STARTUP_OK';

function sendLocalReply(response) {
  const item = { id: 'msg_local_test', type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: reply, annotations: [] }] };
  const envelope = { id: 'resp_local_test', object: 'response', model, status: 'completed', output: [item],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  const events = [
    { type: 'response.created', response: { ...envelope, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: reply },
    { type: 'response.output_text.done', item_id: item.id, output_index: 0, content_index: 0, text: reply },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: envelope },
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

async function main() {
  assert.equal(process.platform, 'darwin', 'This smoke test verifies the macOS sandbox.');
  const version = execFileSync('codex', ['--version'], { env: childEnvironment('diagnostics'), encoding: 'utf8', timeout: 8000 }).trim();
  const originalEnvironment = process.env;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-codex-smoke-')));
  const requests = [];
  const server = http.createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/responses');
      let body = '';
      for await (const chunk of request) body += chunk;
      assert.equal(JSON.parse(body).model, model);
      requests.push(request.url);
      sendLocalReply(response);
    } catch {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end('{"error":{"message":"Unexpected local smoke-test request"}}');
    }
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
    const workingDirectory = path.join(root, 'worktree');
    const runtimeDirectory = path.join(root, 'codex-home');
    const temporaryDirectory = path.join(root, 'temporary');
    for (const directory of [workingDirectory, runtimeDirectory, temporaryDirectory]) fs.mkdirSync(directory);
    const configuration = [
      'model_provider = "nightshift_local_test"', `model = ${JSON.stringify(model)}`,
      '[model_providers.nightshift_local_test]', 'name = "Local smoke test only"',
      `base_url = ${JSON.stringify(endpoint)}`, 'wire_api = "responses"',
      'requires_openai_auth = false', 'request_max_retries = 0', 'stream_max_retries = 0',
    ].join('\n');
    fs.writeFileSync(path.join(runtimeDirectory, 'config.toml'), configuration);
    // Never reuse the real account, proxy, gateway, or user configuration in this test.
    process.env = { PATH: originalEnvironment.PATH, HOME: root, CODEX_HOME: runtimeDirectory,
      TMPDIR: temporaryDirectory, NO_PROXY: '*', OPENAI_BASE_URL: endpoint };
    for (const phase of ['agent', 'review']) {
      const engine = new NightShiftDesktopEngine(root);
      engine.wrapCommand = wrapCommand;
      const run = { taskId: `startup-${phase}`, runtime: 'codex', canceled: false };
      const textArguments = buildCodexTextArguments([], 'Do not use tools. This is a local startup test.', model);
      const prompt = 'Reply with the test marker. Do not execute any tools.';
      const args = phase === 'agent'
        ? ['-s', 'workspace-write', '-a', 'never', 'exec', '--skip-git-repo-check', '--json', `--model=${model}`, '--', prompt]
        : textArguments;
      const previousRequestCount = requests.length;
      const result = await engine._spawnWithTimeout('codex', args, workingDirectory, run, 15000, phase, phase === 'review' ? prompt : undefined, 'codex');
      assert.equal(result.code, 0, `${phase}: ${result.stderr}\n${result.stdout}`);
      assert.equal(result.timedOut, false);
      assert.doesNotMatch(result.stderr, /failed to initialize in-process app-server client|Operation not permitted \(os error 1\)/);
      assert.equal(parseCodexReply(result.stdout), reply);
      assert.equal(requests.length, previousRequestCount + 1, `${phase}: exactly one local model request`);
      assert.equal(fs.readFileSync(path.join(runtimeDirectory, 'config.toml'), 'utf8'), configuration);
      console.log(`PASS ${phase}: sandboxed real Codex initialized and completed a local mock turn.`);
    }
    assert.ok(fs.readdirSync(runtimeDirectory).some(filename => /^state_\d+\.sqlite$/.test(filename)));
    console.log(`PASS ${version}: no paid service, account credentials, or real repository used.`);
  } finally {
    process.env = originalEnvironment;
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
