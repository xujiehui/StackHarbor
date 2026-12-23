'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { inspectServer, callAuthorizedTool, validateServerUrl } = require('../src/team-mcp');

async function fixture(context, paginated = false) {
  const calls = [];
  const definition = { name: 'update_project', description: 'Fixture tool', inputSchema: {
    type: 'object', properties: { project: { type: 'string' }, title: { type: 'string' } },
    required: ['project', 'title'], additionalProperties: false,
  } };
  const transports = new Set();
  const server = http.createServer(async (request, response) => {
    const protocol = new Server({ name: 'local-test', version: '1.0.0' }, { capabilities: { tools: {} } });
    protocol.setRequestHandler(ListToolsRequestSchema, async request => paginated && !request.params?.cursor
      ? { tools: [{ ...definition, name: 'first_page_tool' }], nextCursor: 'next' } : { tools: [definition] });
    protocol.setRequestHandler(CallToolRequestSchema, async message => {
      calls.push(message.params.arguments);
      return { content: [{ type: 'text', text: 'saved' }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    transports.add(transport);
    response.on('close', () => { transports.delete(transport); void protocol.close(); });
    try { await protocol.connect(transport); await transport.handleRequest(request, response); }
    catch { if (!response.headersSent) response.writeHead(500); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    for (const transport of transports) await transport.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const approved = { ...structuredClone(definition), readOnly: false, bindings: { project: '/approved/project' } };
  return { server: { id: 'fixture', url: `http://127.0.0.1:${server.address().port}/mcp`, tools: [approved] }, approved, calls, definition };
}

test('official MCP transport discovers tools and enforces approved project bindings before a real local call', async context => {
  const { server, approved, calls } = await fixture(context);
  assert.equal((await inspectServer(server))[0].name, approved.name);
  assert.deepEqual(calls, []);
  const result = await callAuthorizedTool(server, approved, { title: 'new title' });
  assert.equal(result.content[0].text, 'saved');
  assert.deepEqual(calls, [{ project: '/approved/project', title: 'new title' }]);
  await assert.rejects(callAuthorizedTool(server, approved, { project: '/another', title: 'blocked' }), /授权范围/);
  await assert.rejects(callAuthorizedTool(server, approved, { title: 7 }), /参数/);
  assert.equal(calls.length, 1);
});

test('changed remote tool schemas are rejected without calling the tool', async context => {
  const { server, approved, calls, definition } = await fixture(context);
  definition.inputSchema.properties.extra = { type: 'string' };
  await assert.rejects(callAuthorizedTool(server, approved, { title: 'blocked' }), /定义已变化/);
  assert.equal(calls.length, 0);
});

test('approved tools on later catalog pages remain callable, without replaying the business operation', async context => {
  const { server, approved, calls } = await fixture(context, true);
  assert.deepEqual((await inspectServer(server)).map(tool => tool.name), ['first_page_tool', 'update_project']);
  await callAuthorizedTool(server, approved, { title: 'second page' });
  assert.equal(calls.length, 1);
});

test('credentials in URLs, remote plaintext HTTP, redirects and canceled requests fail closed', async context => {
  for (const address of ['http://example.com/mcp', 'https://user:secret@example.com/mcp', 'https://example.com/mcp?token=secret']) {
    assert.throws(() => validateServerUrl(address));
  }
  const { server } = await fixture(context);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(inspectServer(server, controller.signal));
  const redirector = http.createServer((_request, response) => response.writeHead(307, { Location: server.url }).end());
  await new Promise(resolve => redirector.listen(0, '127.0.0.1', resolve));
  context.after(() => { redirector.closeAllConnections(); redirector.close(); });
  await assert.rejects(inspectServer({ ...server, url: `http://127.0.0.1:${redirector.address().port}/mcp` }));
});
