'use strict';

const files = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { redactSecrets } = require('./renderer/privacy');

const viewports = [[1920, 1080], [1440, 900], [1366, 768], [1024, 768], [390, 844]];

function validateVisualOptions(options) {
  for (const address of [options.beforeUrl, options.afterUrl]) {
    const parsed = new URL(address);
    if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname) ||
        parsed.username || parsed.password || !parsed.port) throw new Error('仅允许带端口的本地 HTTP 服务');
  }
  if (typeof options.dataLabel !== 'string' || !options.dataLabel.trim() || options.dataLabel.length > 120) throw new Error('请填写相同测试数据的标识');
  if (!Array.isArray(options.actions) || options.actions.length > 20) throw new Error('最多 20 步操作');
  for (const action of options.actions) {
    if (!['click', 'fill', 'wait'].includes(action.type) || typeof action.selector !== 'string' || !action.selector.trim() ||
        action.selector.length > 256 || (action.type === 'fill' && (typeof action.value !== 'string' || action.value.length > 1000))) throw new Error('操作格式不正确');
  }
}

function compareBitmaps(before, after) {
  if (before.length !== after.length || !before.length || before.length % 4) throw new Error('图片尺寸不一致');
  const difference = Buffer.alloc(before.length);
  let changedPixels = 0;
  for (let offset = 0; offset < before.length; offset += 4) {
    if (before.readUInt32LE(offset) !== after.readUInt32LE(offset)) {
      changedPixels++;
      difference[offset + 2] = 255;
    } else {
      difference.fill(Math.round(after[offset + 1] * 0.35), offset, offset + 3);
    }
    difference[offset + 3] = 255;
  }
  return { changedPixels, difference, totalPixels: before.length / 4 };
}

async function captureEvidence(userDataDir, options, signal, capture, nativeImage) {
  validateVisualOptions(options);
  const root = path.join(userDataDir, 'visual-evidence');
  await files.mkdir(root, { recursive: true, mode: 0o700 });
  if ((await files.lstat(root)).isSymbolicLink()) throw new Error('截图目录不允许软链接');
  const identifier = randomUUID();
  const directory = path.join(root, identifier);
  await files.mkdir(directory, { mode: 0o700 });
  const results = [];
  const screenshots = [];
  const descriptions = [];
  try {
    for (const [width, height] of viewports) {
      signal.throwIfAborted();
      const settings = { width, height, signal, actions: options.actions };
      const before = await capture({ ...settings, url: options.beforeUrl });
      signal.throwIfAborted();
      const after = await capture({ ...settings, url: options.afterUrl });
      signal.throwIfAborted();
      function normalize(image) {
        const decoded = nativeImage.createFromBuffer(image.png);
        if (decoded.isEmpty()) throw new Error('未能解码截图');
        return decoded.resize({ width, height });
      }
      const original = normalize(before);
      const current = normalize(after);
      const { difference, changedPixels, totalPixels } = compareBitmaps(original.toBitmap(), current.toBitmap());
      const overlay = nativeImage.createFromBitmap(difference, { width, height });
      async function saveImage(image, suffix) {
        const relative = `${identifier}/${width}-${suffix}.png`;
        await files.writeFile(path.join(root, relative), image.toPNG(), { flag: 'wx', mode: 0o600 });
        screenshots.push(relative);
        return relative;
      }
      function errors(field) {
        return [before, after].flatMap((page, index) => page[field].slice(0, 30).map(message =>
          `${index ? '后' : '前'}：${redactSecrets(message).slice(0, 300)}`));
      }
      const result = { width, height, changedPixels, totalPixels, beforeOverflow: before.overflow, afterOverflow: after.overflow,
        consoleErrors: errors('consoleErrors'), requestErrors: errors('requestErrors'),
        beforeImage: await saveImage(original, 'before'), afterImage: await saveImage(current, 'after'), diffImage: await saveImage(overlay, 'diff') };
      results.push(result);
      descriptions.push(`${width}×${height} 差异 ${changedPixels}/${totalPixels} 像素，横向溢出 ${before.overflow}→${after.overflow}px，控制台异常 ${result.consoleErrors.length}，请求异常 ${result.requestErrors.length}`);
    }
    signal.throwIfAborted();
    return { results, screenshots, summary: `测试数据（用户确认）：${redactSecrets(options.dataLabel)}；${descriptions.join('；')}` };
  } catch (error) {
    await files.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function loadVisualImage(userDataDir, task, relative) {
  if (!task.visual?.screenshots?.includes(relative) || !/^[a-f0-9-]{36}\/\d{3,4}-(before|after|diff)\.png$/.test(relative)) throw new Error('截图不属于该任务');
  const root = await files.realpath(userDataDir);
  const location = path.join(root, 'visual-evidence', relative);
  if (await files.realpath(location) !== location) throw new Error('截图路径无效');
  const image = await files.readFile(location);
  return `data:image/png;base64,${image.toString('base64')}`;
}

module.exports = { validateVisualOptions, compareBitmaps, captureEvidence, loadVisualImage };
