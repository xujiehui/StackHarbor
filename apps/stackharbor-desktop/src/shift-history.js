'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { snapshot, markdown } = require('./renderer/review-tools');

function reportDirectory(userDataDir, repoPath) {
  if (!repoPath || !path.isAbsolute(repoPath)) throw new Error('需要仓库绝对路径');
  const key = createHash('sha256').update(path.resolve(repoPath)).digest('hex');
  return path.join(userDataDir, 'shift-reports', key);
}

function reportFile(directory, timestamp) {
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp > 8640000000000000) throw new Error('批次时间无效');
  return path.join(directory, `${timestamp}.json`);
}

function writeReport(file, report) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(report), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function historySnapshot(report) {
  const clean = snapshot(report);
  const cleanId = value => snapshot({ rows: [], summary: value }).summary;
  clean.rows.forEach((row, index) => {
    const source = report.rows[index];
    for (const field of ['requirementId', 'requirementVersion', 'conversationId', 'runId']) {
      const value = source[field];
      if (value === null || Number.isSafeInteger(value)) row[field] = value;
      else if (typeof value === 'string') row[field] = cleanId(value);
    }
    if (Array.isArray(source.runIds)) row.runIds = source.runIds.filter(value => typeof value === 'string').map(cleanId);
  });
  return clean;
}

function readReport(file) {
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (reportFile(path.dirname(file), report.shiftStartedAt) !== file) throw new Error('报告与批次不匹配');
  return { ...historySnapshot(report), archived: report.archived === true };
}

function saveReport(userDataDir, repoPath, report) {
  const directory = reportDirectory(userDataDir, repoPath);
  const file = reportFile(directory, report.shiftStartedAt);
  const clean = historySnapshot(report);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const existing = fs.existsSync(file) ? readReport(file) : null;
  if (existing && existing.finishedAt >= clean.finishedAt) return existing;
  clean.archived = existing?.archived || false;
  writeReport(file, clean);
  return clean;
}

function listReports(userDataDir, repoPath) {
  const directory = reportDirectory(userDataDir, repoPath);
  if (!fs.existsSync(directory)) return [];
  const reports = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^\d+\.json$/.test(entry.name)) continue;
    try {
      reports.push(readReport(path.join(directory, entry.name)));
    } catch (error) {
      if (error.code) throw error;
      console.warn('跳过损坏的夜班报告', entry.name);
    }
  }
  return reports.sort((left, right) => right.shiftStartedAt - left.shiftStartedAt);
}

function updateReports(userDataDir, repoPath, { shiftStartedAt, archived, retentionDays }) {
  const directory = reportDirectory(userDataDir, repoPath);
  if (typeof archived === 'boolean' && retentionDays === undefined) {
    const file = reportFile(directory, shiftStartedAt);
    writeReport(file, { ...readReport(file), archived });
  } else if (archived === undefined && Number.isSafeInteger(retentionDays) && retentionDays > 0 && retentionDays <= 36500) {
    const cutoff = Date.now() - retentionDays * 86400000;
    for (const report of listReports(userDataDir, repoPath)) {
      if (!report.archived && report.finishedAt < cutoff) fs.unlinkSync(reportFile(directory, report.shiftStartedAt));
    }
  } else throw new Error('无效的归档或保留期参数');
  return listReports(userDataDir, repoPath);
}

function checkDirectory(directory) {
  if (!fs.lstatSync(directory).isDirectory()) throw new Error('证据目录无效或为软链');
}

function evidenceReportFile(userDataDir, repoPath, shiftStartedAt) {
  const directory = reportDirectory(userDataDir, repoPath);
  const file = reportFile(directory, shiftStartedAt);
  checkDirectory(path.dirname(directory));
  checkDirectory(directory);
  if (!fs.lstatSync(file).isFile()) throw new Error('报告无效或为软链');
  return file;
}

function updateEvidence(userDataDir, repoPath, shiftStartedAt, taskId, patch, expectedRunId) {
  const file = evidenceReportFile(userDataDir, repoPath, shiftStartedAt);
  const report = readReport(file);
  const matches = report.rows.filter(row => row.id === taskId);
  if (typeof taskId !== 'string' || !taskId || matches.length !== 1) throw new Error('未找到唯一的报告任务');
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)
      || Object.keys(patch).some(key => !['conclusion', 'statusCode', 'visual'].includes(key))) throw new Error('无效的证据更新');
  const [row] = matches;
  if (expectedRunId !== undefined && row.runId && row.runId !== expectedRunId) throw new Error('报告对应的执行轮次已变化');
  if (patch.statusCode === 'returned' && !['ready_for_review', 'returned'].includes(row.statusCode)) {
    throw new Error('只有待验收任务可以打回');
  }
  for (const field of ['conclusion', 'statusCode']) {
    if (patch[field] === undefined) continue;
    if (typeof patch[field] !== 'string') throw new Error('证据字段必须为文本');
    row[field] = patch[field];
  }
  if (patch.statusCode !== undefined) {
    const labels = new Map([['approved', '已本地验收'], ['merged', '已合入本地'], ['published', '已创建 PR'], ['discarded', '已丢弃'], ['returned', '已打回']]);
    if (!labels.has(row.statusCode)) throw new Error('无效的验收状态');
    row.status = labels.get(row.statusCode);
    row.returned = row.statusCode === 'returned';
    const totals = new Map();
    for (const item of report.rows) {
      const label = item.status || '未知';
      totals.set(label, (totals.get(label) || 0) + 1);
    }
    report.summary = [`共 ${report.rows.length} 单`, ...Array.from(totals, ([label, count]) => `${label} ${count}`)].join(' · ');
  }
  if (patch.visual !== undefined) row.visual = patch.visual;
  const updated = { ...historySnapshot(report), archived: report.archived };
  writeReport(file, updated);
  return updated;
}

function readScreenshot(userDataDir, reference) {
  const root = path.join(userDataDir, 'visual-evidence');
  const source = path.join(root, reference);
  try {
    checkDirectory(root);
    checkDirectory(path.dirname(source));
    const stats = fs.lstatSync(source);
    if (!stats.isFile() || stats.nlink !== 1) throw new Error('截图必须为非链接普通文件');
    const descriptor = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(descriptor);
      if (opened.dev !== stats.dev || opened.ino !== stats.ino) throw new Error('截图文件已变化');
      const bytes = fs.readFileSync(descriptor);
      if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('截图不是 PNG 文件');
      return bytes;
    } finally { fs.closeSync(descriptor); }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function exportEvidence(userDataDir, repoPath, shiftStartedAt, destinationDirectory) {
  const report = readReport(evidenceReportFile(userDataDir, repoPath, shiftStartedAt));
  if (!path.isAbsolute(destinationDirectory)) throw new Error('需要导出目录绝对路径');
  checkDirectory(destinationDirectory);
  const directory = fs.mkdtempSync(path.join(destinationDirectory, `nightshift-${shiftStartedAt}-`));
  try {
    const copied = new Set();
    const references = new Set(report.rows.flatMap(row => row.visual?.screenshots || []));
    for (const reference of references) {
      const bytes = readScreenshot(userDataDir, reference);
      if (!bytes) continue;
      const target = path.join(directory, 'screenshots', reference);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
      copied.add(reference);
    }
    fs.writeFileSync(path.join(directory, 'report.md'), markdown(report, copied), { flag: 'wx', mode: 0o600 });
    return directory;
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

module.exports = { saveReport, listReports, updateReports, updateEvidence, exportEvidence };
