'use strict';

function getReviewFiles(diffs = [], patterns = ['.env*', 'migrations/*', 'package-lock.json']) {
  const rules = patterns.map(pattern => pattern.trim()).filter(Boolean).map(pattern => ({
    basename: !pattern.includes('/'),
    regex: new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*|\*/g, token => token === '**' ? '.*' : '[^/]*') + '$'),
  }));
  return diffs.filter(({ file, protectedHit }) => !protectedHit && typeof file === 'string' && !/[\\:\x00-\x1f\x7f]/.test(file) &&
    file.split('/').every(part => part && !/^\.{1,2}$|^\.git$/i.test(part)) &&
    !rules.some(rule => rule.regex.test(rule.basename ? file.split('/').pop() : file)));
}

function appendReviewSyntax(element, text) {
  const tokens = /\/\/.*|#.*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`|\b(?:async|await|break|case|class|const|def|else|export|false|for|from|function|if|import|let|new|null|return|throw|true|var|while|\d+(?:\.\d+)?)\b/g;
  let offset = 0;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    element.append(text.slice(offset, match.index));
    const span = document.createElement('span');
    span.style.color = /^[#/]/.test(token) ? '#94a3b8' : /^["'`]/.test(token) ? '#fcd34d' : /^\d/.test(token) ? '#7dd3fc' : '#c4b5fd';
    span.textContent = token;
    element.append(span);
    offset = match.index + token.length;
  }
  element.append(text.slice(offset));
}

function buildReviewRows(lines, hideWhitespace) {
  const rows = [];
  let beforeNumber, afterNumber;
  let removed = [], added = [];
  function flushChanges() {
    for (let index = 0; index < Math.max(removed.length, added.length); index++) {
      const before = removed[index], after = added[index];
      const normalize = cell => (cell?.text.slice(1) || '').replace(/\s/g, '');
      if (hideWhitespace && normalize(before) === normalize(after)) continue;
      rows.push({ before, after, changed: true });
    }
    removed = [];
    added = [];
  }
  for (const { t: type, s: text } of lines) {
    if (type === 'del' || type === 'add') {
      if (type === 'del') removed.push({ text, number: beforeNumber == null ? null : beforeNumber++ });
      else added.push({ text, number: afterNumber == null ? null : afterNumber++ });
      continue;
    }
    flushChanges();
    if (type === 'hunk') {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
      beforeNumber = match ? Number(match[1]) : null;
      afterNumber = match ? Number(match[2]) : null;
    }
    if (type === 'ctx' && beforeNumber != null && text.startsWith(' ')) {
      rows.push({ before: { text, number: beforeNumber++ }, after: { text, number: afterNumber++ } });
    } else rows.push({ header: text });
  }
  flushChanges();
  return rows;
}

function appendReviewFeedback(file, side, number) {
  if (!document.getElementById('retryFeedbackInput')) document.getElementById('retryTaskBtn')?.click();
  const input = document.getElementById('retryFeedbackInput');
  if (!input) return;
  input.value += `${input.value ? '\n' : ''}${file}:${number}（${side}）：`;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

const reviewSelections = new WeakMap();

function renderDiffReview(task) {
  const detail = document.getElementById('triageDetail');
  if (!detail) return;
  detail.querySelector('#diffReview')?.remove();
  const repoPath = activeRepo?.repoPath;
  const files = getReviewFiles(task.diffs, state.protectedPaths);
  const panel = document.createElement('section');
  panel.id = 'diffReview';
  panel.className = 'p-4 text-xs text-slate-300 border-t border-slate-800';
  detail.append(panel);
  if (files.length !== task.diffs.length) panel.append('受保护或无效路径已隐藏。');
  if (!files.length) {
    panel.append('暂无可审查的代码变更。');
    return;
  }

  const selection = reviewSelections.get(task) || { file: files[0].file, query: '', hideWhitespace: false, collapsed: new Set() };
  let fullLines = null, request = 0;
  reviewSelections.set(task, selection);
  let current = files.find(diff => diff.file === selection.file) || files[0];
  const canRetry = detail.querySelector('#retryTaskBtn')?.disabled === false;
  const controls = document.createElement('div');
  controls.className = 'flex flex-wrap items-center gap-2 py-2';
  controls.innerHTML = `<strong>分栏审查</strong>
    <input type="search" aria-label="搜索当前文件" placeholder="搜索当前文件" class="bg-obsidian-950 rounded-lg border border-slate-700 p-1">
    <label><input type="checkbox"> 隐藏纯空白变更</label>
    <button type="button" class="text-sky-300">复制原始预览</button>
    <button type="button" data-tree class="text-sky-300">折叠全部</button>
    <button type="button" data-context class="text-sky-300">完整上下文</button>
    <select aria-label="编辑器" class="bg-obsidian-950"><option value="cursor">Cursor</option><option value="code">VS Code</option></select>
    <button type="button" data-open class="text-sky-300">打开文件</button><span role="status"></span>`;
  const contextButton = controls.querySelector('[data-context]');
  const treeButton = controls.querySelector('[data-tree]');
  const editor = controls.querySelector('select');
  const search = controls.querySelector('[type=search]');
  const whitespace = controls.querySelector('[type=checkbox]');
  const status = controls.querySelector('[role=status]');
  const tree = document.createElement('nav');
  tree.setAttribute('aria-label', '变更文件');
  tree.style.cssText = 'max-height:150px;overflow:auto;overflow-wrap:anywhere';
  const heading = document.createElement('p');
  heading.className = 'py-2 font-mono text-slate-400';
  heading.style.overflowWrap = 'anywhere';
  const grid = document.createElement('div');
  grid.className = 'font-mono text-[11px] border border-slate-800 rounded-lg bg-obsidian-950';
  grid.style.cssText = 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));max-height:460px;overflow:auto';
  panel.append(controls, tree, heading, grid);
  search.value = selection.query;
  whitespace.checked = selection.hideWhitespace;

  const directories = new Map([['', tree]]);
  const buttons = new Map();
  for (const diff of files) {
    const parts = diff.file.split('/');
    const name = parts.pop();
    let path = '', parent = tree;
    for (const part of parts) {
      path += `${part}/`;
      if (!directories.has(path)) {
        const folder = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = part;
        const folderPath = path;
        folder.open = !selection.collapsed.has(folderPath);
        folder.ontoggle = () => {
          if (folder.open) selection.collapsed.delete(folderPath);
          else selection.collapsed.add(folderPath);
          updateTreeButton();
        };
        folder.style.paddingLeft = '10px';
        folder.append(summary);
        parent.append(folder);
        directories.set(path, folder);
      }
      parent = directories.get(path);
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'block px-3 py-1 text-left font-mono';
    button.textContent = `${name}  +${diff.adds} −${diff.dels}`;
    button.onclick = () => {
      request++;
      fullLines = null;
      contextButton.disabled = false;
      current = diff;
      selection.file = diff.file;
      refresh();
    };
    buttons.set(diff, button);
    parent.append(button);
  }

  function updateTreeButton() {
    treeButton.hidden = directories.size === 1;
    treeButton.textContent = [...directories.values()].some(folder => folder.open) ? '折叠全部' : '展开全部';
  }
  updateTreeButton();
  treeButton.onclick = () => {
    const expand = treeButton.textContent === '展开全部';
    for (const folder of directories.values()) if (folder !== tree) folder.open = expand;
    updateTreeButton();
  };
  contextButton.onclick = async () => {
    if (fullLines) {
      fullLines = null;
      return refresh();
    }
    const sequence = ++request;
    contextButton.disabled = true;
    status.textContent = '正在加载…';
    try {
      const result = await desktop.readDiffContext(repoPath, task.id, current.file);
      if (sequence !== request || !panel.isConnected || current.file !== result.file) return;
      fullLines = result.lines;
      refresh();
    } catch (error) {
      if (sequence === request) status.textContent = error.message;
    } finally {
      if (sequence === request) contextButton.disabled = false;
    }
  };
  async function openEditor(line) {
    const source = current;
    try {
      await desktop.openDiffEditor(repoPath, task.id, source.file, editor.value, line);
      if (source === current) status.textContent = `已打开第 ${line} 行`;
    } catch (error) {
      if (source === current) status.textContent = error.message;
    }
  }
  controls.querySelector('[data-open]').onclick = () => openEditor(1);

  function appendCell(cell, side, changed, pattern) {
    const element = document.createElement('div');
    element.style.cssText = 'padding:3px 6px;white-space:pre-wrap;overflow-wrap:anywhere;tab-size:2';
    grid.append(element);
    if (!cell) return;
    if (changed) element.className = side === '旧版' ? 'diff-del text-rose-200' : 'diff-add text-emerald-200';
    if (cell.number) {
      const label = document.createElement(canRetry ? 'button' : 'span');
      label.textContent = `${cell.number} `;
      label.className = 'text-sky-300';
      if (canRetry) {
        label.type = 'button';
        label.title = `反馈${side}第 ${cell.number} 行`;
        label.onclick = () => appendReviewFeedback(current.file, side, cell.number);
      }
      element.append(label);
      if (side === '新版') {
        const jump = document.createElement('button');
        jump.type = 'button';
        jump.title = `在编辑器打开第 ${cell.number} 行`;
        jump.textContent = '↗ ';
        jump.onclick = () => openEditor(cell.number);
        element.append(jump);
      }
    }
    const appendText = text => cell.number ? appendReviewSyntax(element, text) : element.append(text);
    if (!pattern) return appendText(cell.text);
    cell.text.split(pattern).forEach((fragment, index) => {
      if (index % 2 === 0) return appendText(fragment);
      const mark = document.createElement('mark');
      mark.textContent = fragment;
      element.append(mark);
    });
  }

  function refresh() {
    selection.query = search.value;
    selection.hideWhitespace = whitespace.checked;
    const pattern = search.value && new RegExp(`(${search.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'i');
    for (const [diff, button] of buttons) {
      button.setAttribute('aria-current', String(diff === current));
      button.classList.toggle('text-sky-300', diff === current);
    }
    heading.textContent = current.file + (canRetry ? ' · 点击行号添加打回意见' : '');
    grid.replaceChildren();
    grid.scrollTop = 0;
    appendCell({ text: '旧版' });
    appendCell({ text: '新版' });
    let count = 0;
    contextButton.textContent = fullLines ? '返回预览' : '完整上下文';
    for (const row of buildReviewRows(fullLines || current.lines, whitespace.checked)) {
      if (pattern && ![row.header, row.before?.text, row.after?.text].some(text => text && pattern.test(text))) continue;
      if (row.header != null) {
        appendCell({ text: row.header }, null, false, pattern);
        grid.lastElementChild.style.gridColumn = '1 / -1';
        grid.lastElementChild.className = 'diff-hunk';
      } else {
        appendCell(row.before, '旧版', row.changed, pattern);
        appendCell(row.after, '新版', row.changed, pattern);
      }
      count++;
    }
    status.textContent = pattern ? `匹配 ${count} 行` : count ? '' : '暂无文本预览';
  }
  search.oninput = whitespace.onchange = refresh;
  controls.querySelector('button').onclick = async () => {
    const source = current;
    try {
      await navigator.clipboard.writeText(source.lines.map(line => line.s).join('\n'));
      if (source === current) status.textContent = '已复制';
    } catch {
      if (source === current) status.textContent = '复制失败，请手动选择文本';
    }
  };
  refresh();
}

if (typeof module !== 'undefined') module.exports = { getReviewFiles, buildReviewRows, appendReviewFeedback, renderDiffReview };
