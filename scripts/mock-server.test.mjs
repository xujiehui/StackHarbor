import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { claimedTask, daemonAuthorization } from './mock-fixtures.mjs';
import { createMockServer } from './mock-server.mjs';

test('daemon HTTP fallback and WS RPC use the same claim fixture', { timeout: 5000 }, async () => {
  const server = createMockServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = `127.0.0.1:${server.address().port}`;
  const client = new WebSocket(`ws://${host}/api/daemon/ws`, { headers: { authorization: daemonAuthorization } });
  try {
    const [hint] = await once(client, 'message');
    assert.equal(JSON.parse(hint).type, 'daemon:task_available');
    const body = { runtime_ids: [claimedTask.runtime_id], max_tasks: 1, held_task_ids: [] };
    client.send(JSON.stringify({ type: 'daemon:rpc_request', payload: { request_id: 'mock-1', method: 'tasks.claim', body } }));
    const [rpcFrame] = await once(client, 'message');
    const rpc = JSON.parse(rpcFrame);
    assert.equal(rpc.type, 'daemon:rpc_response');
    assert.equal(rpc.payload.request_id, 'mock-1');
    const response = await fetch(`http://${host}/api/daemon/tasks/claim`, {
      method: 'POST', headers: { authorization: daemonAuthorization, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    assert.equal(rpc.payload.status, response.status);
    assert.deepEqual(rpc.payload.body, await response.json());
    assert.deepEqual(rpc.payload.body.tasks, [claimedTask]);
  } finally {
    client.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('backlog write returns issue data and suppresses dispatch in the mock', { timeout: 5000 }, async () => {
  const server = createMockServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/issues`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Example', status: 'backlog' }),
    });
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.issue.title, 'Example');
    assert.deepEqual(result.dispatch, { outcome: 'suppressed', reason_code: 'run_suppressed' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
