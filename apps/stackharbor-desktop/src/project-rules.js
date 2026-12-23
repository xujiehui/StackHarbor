'use strict';

const { constants, promises: fs } = require('node:fs');
const path = require('node:path');

const fileLimit = 32 * 1024;
const totalLimit = 96 * 1024;

async function readRules(repoPath) {
  if (!path.isAbsolute(repoPath) || !(await fs.lstat(path.resolve(repoPath))).isDirectory()) {
    throw new Error('请选择真实仓库目录');
  }
  const root = await fs.realpath(repoPath);
  const candidates = ['AGENTS.md', 'CLAUDE.md', '.cursorrules'];
  const directory = path.join(root, '.cursor', 'rules');
  const files = [];
  const warnings = [];
  try {
    if (await fs.realpath(directory) !== directory) throw new Error('链接目录');
    const entries = await fs.opendir(directory);
    for await (const entry of entries) {
      if (!/\.(mdc|md)$/.test(entry.name)) continue;
      if (candidates.length >= 35) {
        warnings.push('Cursor 规则最多预览 32 个文件');
        break;
      }
      candidates.push(`.cursor/rules/${entry.name}`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') warnings.push('已跳过不可访问或链接的 Cursor 规则目录');
  }

  let remaining = totalLimit;
  for (const name of candidates.sort()) {
    const filename = path.join(root, name);
    let handle;
    try {
      const info = await fs.lstat(filename);
      if (!info.isFile() || info.nlink !== 1 || await fs.realpath(filename) !== filename) throw new Error('非普通文件');
      handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const opened = await handle.stat();
      if (info.ino !== opened.ino || info.dev !== opened.dev || !opened.isFile()) throw new Error('文件已变更');
      const limit = Math.min(fileLimit, remaining);
      if (opened.size > limit) throw new Error('超过大小限制');
      const buffer = Buffer.alloc(limit + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== opened.size || bytesRead > limit) throw new Error('文件大小已变更');
      const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)).trim();
      if (content.includes('\0')) throw new Error('二进制文件');
      if (content) files.push({ name, content });
      remaining -= bytesRead;
    } catch (error) {
      if (error.code !== 'ENOENT') warnings.push(`已跳过 ${name}（链接、不可读或超限；单文件 32 KiB，合计 96 KiB）`);
    } finally {
      await handle?.close();
    }
  }
  return { files, warnings };
}

module.exports = { readRules };
