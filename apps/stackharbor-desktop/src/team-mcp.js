'use strict';

const { isDeepStrictEqual } = require('node:util');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const Ajv = require('ajv');

function validateServerUrl(value) {
  const address = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(address.hostname);
  if (address.username || address.password || address.hash || address.search ||
      (address.protocol !== 'https:' && !(address.protocol === 'http:' && loopback))) {
    throw new Error('MCP 仅支持 HTTPS 或本机 HTTP 地址，不接受 URL 中的凭据或查询参数。');
  }
  return address;
}

async function withServer(server, signal, operation, authorization = '') {
  const address = validateServerUrl(server.url);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, 30000);
  const client = new Client({ name: 'nightshift-authorized-tools', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(address, {
    requestInit: { ...(authorization ? { headers: { Authorization: `Bearer ${authorization}` } } : {}) },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    fetch: async (input, options = {}) => {
      const destination = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (destination.href !== address.href) throw new Error('MCP 请求地址发生变化，已阻止。');
      return fetch(input, { ...options, redirect: 'error', signal: controller.signal });
    },
  });
  try {
    await client.connect(transport, { signal: controller.signal, timeout: 30000 });
    return await operation(client, controller.signal);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    controller.abort();
    await client.close();
  }
}

async function readToolCatalog(client, signal) {
  const tools = [];
  const cursors = new Set();
  let cursor;
  do {
    const page = await client.listTools(cursor ? { cursor } : {}, { signal, timeout: 30000 });
    tools.push(...page.tools);
    if (tools.length > 100 || (page.nextCursor && cursors.has(page.nextCursor))) throw new Error('MCP 工具目录超限或分页异常。');
    cursor = page.nextCursor;
    cursors.add(cursor);
  } while (cursor);
  return tools;
}

async function inspectServer(server, signal, authorization) {
  return withServer(server, signal, async (client, requestSignal) => (await readToolCatalog(client, requestSignal))
    .map(tool => ({ name: tool.name, description: String(tool.description || '').slice(0, 2000), inputSchema: tool.inputSchema })), authorization);
}

async function callAuthorizedTool(server, approvedTool, argumentsValue, signal, authorization) {
  const argumentsObject = structuredClone(argumentsValue);
  if (!argumentsObject || typeof argumentsObject !== 'object' || Array.isArray(argumentsObject)) throw new Error('MCP 参数必须为对象。');
  for (const [field, value] of Object.entries(approvedTool.bindings || {})) {
    if (Object.hasOwn(argumentsObject, field) && !isDeepStrictEqual(argumentsObject[field], value)) throw new Error('MCP 参数超出项目固定授权范围。');
    argumentsObject[field] = structuredClone(value);
  }
  const validator = new Ajv({ strict: false, allErrors: false, validateFormats: false }).compile(approvedTool.inputSchema);
  if (!validator(argumentsObject)) throw new Error('MCP 工具参数不符合已批准的结构。');
  return withServer(server, signal, async (client, requestSignal) => {
    const catalog = await readToolCatalog(client, requestSignal);
    const actualTool = catalog.find(tool => tool.name === approvedTool.name);
    if (!actualTool || !isDeepStrictEqual(actualTool.inputSchema, approvedTool.inputSchema)) {
      throw new Error('MCP 工具定义已变化，请重新核对并授权，未调用工具。');
    }
    // 写操作不能在超时、断连或取消后重试：服务端可能已经执行。
    try {
      const result = await client.callTool({ name: approvedTool.name, arguments: argumentsObject }, undefined,
        { signal: requestSignal, timeout: 30000, resetTimeoutOnProgress: false });
      if (result.isError) throw new Error('MCP 返回执行错误，需核对服务端状态。');
      if (Buffer.byteLength(JSON.stringify(result)) > 128 * 1024) throw new Error('MCP 响应超过允许大小。');
      return result;
    } catch {
      throw new Error('MCP 调用结果未能确认，请人工核对服务端；本次不会自动重试。');
    }
  }, authorization);
}

module.exports = { validateServerUrl, inspectServer, callAuthorizedTool };
