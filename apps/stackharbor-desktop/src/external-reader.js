'use strict';

const { endpoint, fromFile } = require('./renderer/external-tasks');
const { redactSecrets } = require('./renderer/privacy');

async function readExternal(request, confirm, get = fetch) {
  if (typeof request?.link !== 'string' || typeof request?.token !== 'string') throw new Error('外部资料参数无效。');
  const target = endpoint(request.source, request.link);
  const token = request.token.trim();
  if (token && !/^[\w.-]{1,512}$/.test(token)) throw new Error('请检查访问令牌格式。');
  const github = target.source === 'GitHub';
  if (!github && !token) throw new Error('读取 Figma 节点需要个人访问令牌。');
  const approved = await confirm({
    type: 'question', buttons: ['取消', '只读获取'], defaultId: 0, cancelId: 0,
    message: `从 ${target.source} 获取一项外部资料？`,
    detail: `${target.link}\n将向 ${new URL(target.api).hostname} 发起单次 GET 请求${token ? '，仅本次携带所填令牌' : '，不带令牌'}。不会上传项目文件。请在保存前检查外部指令。`,
  });
  if (!approved) return { canceled: true };
  const headers = { Accept: 'application/json', 'User-Agent': 'StackHarbor-Desktop' };
  if (token) {
    if (github) headers.Authorization = 'Bearer ' + token;
    else headers['X-Figma-Token'] = token;
  }
  const signal = AbortSignal.timeout(15000);
  let data;
  try {
    const result = await get(target.api, { method: 'GET', headers, redirect: 'error', credentials: 'omit', signal });
    if (!result.ok) {
      await result.body?.cancel();
      const message = { 401: '请核对令牌', 403: '访问受限，请检查读取权限和配额', 404: '资料不存在或无权访问', 429: '请求过于频繁，请稍后重试' };
      return { error: `${target.source} ${result.status} · ${message[result.status] || '请稍后重试'}` };
    }
    const bytes = [];
    let size = 0;
    for await (const chunk of result.body) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) return { error: '响应超过 2 MB，请选择更小的节点或改用导出文件。' };
      bytes.push(chunk);
    }
    data = JSON.parse(Buffer.concat(bytes).toString('utf8'));
  } catch {
    throw new Error(signal.aborted ? '读取超时，请稍后重试。' : '读取失败，请检查网络或改用本地导出文件。');
  }
  let entry;
  if (github) {
    if (!data?.title || data.pull_request) throw new Error('请选择 GitHub Issue，暂不导入 PR。');
    entry = { title: data.title, body: data.body, number: data.number };
  } else {
    const node = data?.nodes?.[target.id]?.document;
    if (!node?.name) throw new Error('未找到指定的 Figma 节点。');
    const names = (node.children || []).slice(0, 80).map(child => child.characters || child.name).filter(Boolean);
    entry = { title: node.name, id: target.id, description: [node.type, node.characters, ...names].filter(Boolean).join('\n') };
  }
  const content = JSON.stringify(entry, (_, value) => typeof value === 'string' && token ?
    value.replaceAll(token, '[已隐藏]') : value);
  if (content.length > 100000) throw new Error('内容过长，请改用本地导入。');
  return { link: redactSecrets(target.link), drafts: fromFile(target.source, content) };
}

module.exports = { readExternal };
