import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { issue, claimedTask, dispatch, daemonAuthorization } from './mock-fixtures.mjs';

function sendJSON(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function readJSON(request) {
  const chunks = [];
  let bytesRead = 0;
  for await (const chunk of request) {
    bytesRead += chunk.length;
    if (bytesRead > 65536) throw new Error('mock body exceeds 64 KiB');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function claim(body) {
  const validRequest = Array.isArray(body?.runtime_ids) && Number.isInteger(body.max_tasks) && body.max_tasks > 0;
  if (!validRequest) return { status: 400, body: { error: 'invalid_claim_request' } };
  const requested = body.runtime_ids.includes(claimedTask.runtime_id);
  return { status: 200, body: { tasks: requested ? [claimedTask] : [] } };
}

async function handleHTTP(request, response) {
  const path = new URL(request.url, 'http://127.0.0.1').pathname;
  if (path.startsWith('/api/daemon/') && request.headers.authorization !== daemonAuthorization) {
    sendJSON(response, 401, { error: 'mock_daemon_authorization_required' });
    return;
  }
  switch (`${request.method} ${path}`) {
    case 'GET /healthz': return sendJSON(response, 200, { status: 'mock' });
    case 'GET /api/issues': return sendJSON(response, 200, { issues: [issue] });
    case `GET /api/issues/${issue.identifier}`: return sendJSON(response, 200, issue);
    case 'POST /api/issues': {
      const body = await readJSON(request);
      if (typeof body?.title !== 'string' || !body.title.trim()) return sendJSON(response, 400, { error: 'title_required' });
      const status = typeof body.status === 'string' ? body.status : 'todo';
      const outcome = body.suppress_run || status === 'backlog'
        ? { outcome: 'suppressed', reason_code: 'run_suppressed' }
        : dispatch;
      return sendJSON(response, 201, { issue: { ...issue, title: body.title, status }, dispatch: outcome });
    }
    case 'POST /api/daemon/heartbeat': return sendJSON(response, 200, { capabilities: ['rpc-v1'] });
    case 'POST /api/daemon/tasks/claim': {
      const result = claim(await readJSON(request));
      return sendJSON(response, result.status, result.body);
    }
    default: return sendJSON(response, 404, { error: 'no_mock_fixture' });
  }
}

export function createMockServer() {
  const server = createServer((request, response) => {
    handleHTTP(request, response).catch(() => {
      if (!response.headersSent) sendJSON(response, 400, { error: 'invalid_mock_request' });
    });
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/api/daemon/ws' || request.headers.origin || request.headers.authorization !== daemonAuthorization) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => sockets.emit('connection', client));
  });
  sockets.on('connection', (client) => {
    const send = (type, payload) => client.send(JSON.stringify({ type, payload }));
    client.on('error', () => client.terminate());
    client.on('message', (data) => {
      try {
        const frame = JSON.parse(data.toString());
        if (frame.type === 'daemon:heartbeat') send('daemon:heartbeat_ack', { capabilities: ['rpc-v1'] });
        if (frame.type === 'daemon:rpc_request' && typeof frame.payload?.request_id === 'string') {
          const { request_id: requestID, method, body } = frame.payload;
          const result = method === 'tasks.claim' ? claim(body) : { status: 404, error: 'unknown_rpc_method' };
          send('daemon:rpc_response', { request_id: requestID, ...result });
        }
      } catch {
        client.close(1007, 'invalid JSON frame');
      }
    });
    send('daemon:task_available', { runtime_id: claimedTask.runtime_id, task_id: claimedTask.task_id });
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.MOCK_PORT ?? 8787);
  const server = createMockServer().listen(port, '127.0.0.1', () => {
    console.log(`Fixture-only mock listening at http://127.0.0.1:${server.address().port}`);
  });
}
