'use strict';

function conversationIcon(name, className = '') {
  return `<i data-lucide="${escapeHtml(name)}" width="17" height="17" class="${className}" aria-hidden="true"></i>`;
}

function conversationRobot(size = 32) {
  return `<svg aria-hidden="true" viewBox="0 0 32 32" width="${size}" height="${size}" shape-rendering="crispEdges" class="harborBot">
    <path fill="currentColor" d="M13 1h6v4h-2v3h8v2h2v3h3v10h-3v3h-3v2H8v-2H5v-3H2V13h3v-3h2V8h8V5h-2Z"/>
    <path fill="white" opacity=".45" d="M8 8h16v2H8zM5 11h2v13H5zM13 1h4v2h-4z"/>
    <path fill="#001e26" opacity=".34" d="M2 20h3v3H2zM27 17h3v6h-3zM24 24h3v2h-3zM8 26h16v2H8z"/>
    <path fill="#09222b" d="M10 12h12v2h2v7h-2v2H10v-2H8v-7h2Z"/>
    <path fill="#adffdc" d="M11 15h3v5h-3zM18 15h3v5h-3z"/></svg>`;
}

function conversationProviderIcon(provider) {
  return typeof harborProviderIcon === 'function' ? harborProviderIcon(provider)
    : conversationIcon(provider === 'claude' ? 'asterisk' : 'terminal');
}

function renderConversationRichText(content) {
  // Escape the model output before applying the deliberately small, non-HTML format.
  return String(content || '').split('```').map((section, index) => {
    if (index % 2) return `<pre class="codeBlock">${escapeHtml(section.replace(/^[\w+-]*\n/, '').trim())}</pre>`;
    return section.trim().split(/\n\n+/).filter(Boolean).map(paragraph => `<p>${escapeHtml(paragraph)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>').replaceAll('\n', '<br>')}</p>`).join('');
  }).join('');
}

function renderConversationReferenceToken(reference, removable = false) {
  const referenceType = reference.type === 'task' ? 'task' : 'requirement';
  return `<span class="quoteToken"><button type="button" data-action="open-reference" data-reference-type="${referenceType}" data-reference-id="${escapeHtml(reference.id)}">${conversationIcon(referenceType === 'task' ? 'list-todo' : 'file-text')}<span class="clip">${escapeHtml(reference.id)} · ${escapeHtml(reference.title)}</span></button>${removable ? `<button type="button" class="ico" data-action="remove-reference" data-reference-type="${referenceType}" data-reference-id="${escapeHtml(reference.id)}" aria-label="移除引用 ${escapeHtml(reference.title)}">${conversationIcon('x')}</button>` : ''}</span>`;
}

function formatConversationTimestamp(timestamp, dateOnly = false) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  return new Date(timestamp).toLocaleString('zh-CN', dateOnly
    ? { month: 'numeric', day: 'numeric' } : { hour: '2-digit', minute: '2-digit', hour12: false });
}

function getConversationGroup(thread, now = new Date()) {
  if (thread.pinned) return '置顶';
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const timestamp = thread.updatedAt || thread.createdAt || 0;
  if (timestamp >= midnight) return '今天';
  if (timestamp >= midnight - 86400000) return '昨天';
  return timestamp >= midnight - 6 * 86400000 ? '最近 7 天' : '更早';
}

function renderConversationThreadList(conversations, session, getStatus) {
  const keyword = String(session.search || '').trim().toLocaleLowerCase();
  const visible = conversations.filter(thread => Boolean(thread.archived) === Boolean(session.archived) &&
    (!keyword || [thread.title, ...(thread.messages || []).map(message => message.content)].join(' ').toLocaleLowerCase().includes(keyword)));
  return ['置顶', '今天', '昨天', '最近 7 天', '更早'].map(group => {
    const threads = visible.filter(thread => getConversationGroup(thread) === group)
      .sort((first, second) => (second.updatedAt || second.createdAt || 0) - (first.updatedAt || first.createdAt || 0));
    if (!threads.length) return '';
    return `<section class="historyGroup"><h3>${group === '置顶' ? conversationIcon('pin') : ''}${group}</h3>${threads.map(thread => {
      const status = getStatus(thread);
      return `<div class="threadWrap ${session.selected === thread.id ? 'current' : ''}"><button type="button" class="threadPick" data-session="${escapeHtml(thread.id)}" aria-current="${session.selected === thread.id}" title="${escapeHtml(thread.title)}">${conversationIcon('message-circle')}<span class="clip">${escapeHtml(thread.title)}</span><small>${status || formatConversationTimestamp(thread.updatedAt || thread.createdAt, getConversationGroup(thread) === '更早')}</small></button><button type="button" class="ico rowMore" data-action="manage-thread" data-thread-id="${escapeHtml(thread.id)}" aria-label="管理会话 ${escapeHtml(thread.title)}">${conversationIcon('ellipsis')}</button></div>`;
    }).join('')}</section>`;
  }).join('') || `<div class="noneFound">${conversationIcon('search')}<span>${keyword ? '未找到匹配的会话' : session.archived ? '暂无归档会话' : '还没有对话'}</span></div>`;
}

function renderConversationOutputCards(messageIndex, requirements, tasks, lastAssistantIndex) {
  const matchesTurn = item => Number.isInteger(item.conversationMessageIndex)
    ? item.conversationMessageIndex === messageIndex : messageIndex === lastAssistantIndex;
  const cards = requirements.filter(matchesTurn).map(requirement => {
    const version = requirement.versions?.at(-1);
    const plan = version?.plan || [];
    const confirmed = Boolean(version?.taskIds);
    return `<section class="planCard"><div class="btw"><h3 class="row g8">${conversationIcon('git-fork', 'ac')}${confirmed ? '关联任务' : plan.length ? '任务拆解计划' : '关联需求'}</h3><span class="badge" style="--c:var(--${confirmed ? 'go' : plan.length ? 'yellow' : 'mut'})">${confirmed ? '已入队' : plan.length ? '待确认' : '草稿'}</span></div>
      ${plan.length ? `<div class="planSteps">${plan.map((step, index) => `<div class="planStep"><span class="stepIcon ${['blue', 'purple', 'green'][index % 3]}">${conversationIcon(['folder', 'layers', 'shield-check'][index % 3])}</span><div class="grow"><b>${escapeHtml(step.title)}</b>${step.risk ? `<small>${escapeHtml(step.risk)}</small>` : ''}</div></div>`).join('')}</div>` : ''}
      <div class="planFoot"><button type="button" class="refJump" data-action="open-reference" data-reference-type="requirement" data-reference-id="${escapeHtml(requirement.id)}">${conversationIcon('file-text')}<span class="clip">${escapeHtml(requirement.id)} · ${escapeHtml(requirement.title)}</span></button><button type="button" class="btn planGo" data-action="open-reference" data-reference-type="requirement" data-reference-id="${escapeHtml(requirement.id)}">${confirmed ? '查看需求' : plan.length ? '查看并确认' : '查看需求'}</button></div></section>`;
  });
  cards.push(...tasks.filter(task => matchesTurn(task) && !task.requirementId).map(task => `<div class="planCard outputTask"><button type="button" class="planStep" data-progress="${escapeHtml(task.id)}"><span class="badge">${escapeHtml(statusMeta[task.status]?.label || task.status)}</span><span class="grow clip">${escapeHtml(task.title)}</span>${conversationIcon('chevron-right')}</button></div>`));
  return cards.join('');
}

function renderConversationTurns({ messages, requirements, tasks, locked }) {
  const lastAssistantIndex = messages.findLastIndex(message => message.role === 'assistant');
  return messages.map((message, messageIndex) => {
    const references = Array.isArray(message.references) ? message.references : [];
    const timestamp = formatConversationTimestamp(message.createdAt);
    if (message.role === 'user') return `<article class="userTurn chat-message chat-user"><div class="userTalk"><div class="userText">${references.length ? `<div class="quoteRow">${references.map(reference => renderConversationReferenceToken(reference)).join('')}</div>` : ''}${escapeHtml(message.displayContent ?? message.content)}</div><div class="userBelow"><button type="button" class="ico" data-action="copy-message" data-message-index="${messageIndex}" aria-label="复制消息">${conversationIcon('copy')}</button><button type="button" class="ico" data-action="reuse-message" data-message-index="${messageIndex}" aria-label="放回输入框" ${locked ? 'disabled' : ''}>${conversationIcon('pencil')}</button><small>${timestamp}</small></div></div><div class="member" title="我">我</div></article>`;
    return `<article class="botTurn chat-message chat-assistant"><div class="robotAvatar">${conversationRobot()}</div><div class="botBody"><div class="speaker"><b>${escapeHtml(message.roleName || '归栈助手')}</b><span class="modelLabel" title="${escapeHtml(message.model || 'CLI 默认')}">${conversationProviderIcon(message.provider)}${message.provider === 'claude' ? 'Claude Code' : 'Codex'}</span><small>${timestamp}</small></div><div class="answer">${renderConversationRichText(message.content)}</div>
      ${renderConversationOutputCards(messageIndex, requirements, tasks, lastAssistantIndex)}
      <div class="turnActions chat-workflow-actions"><button type="button" class="ico" data-action="copy-message" data-message-index="${messageIndex}" aria-label="复制回复">${conversationIcon('copy')}</button><button type="button" class="ico" data-action="regenerate" data-message-index="${messageIndex}" aria-label="重新生成回复" title="重新生成并保留原会话" ${locked ? 'disabled' : ''}>${conversationIcon('refresh-cw')}</button><i class="sep"></i><button type="button" class="miniAction" data-action="task" data-message-index="${messageIndex}" ${locked ? 'disabled' : ''}>${conversationIcon('list-todo')}转为任务</button><button type="button" class="miniAction" data-action="requirement" data-message-index="${messageIndex}" ${locked ? 'disabled' : ''}>${conversationIcon('file-text')}整理为需求</button></div></div></article>`;
  }).join('');
}

function renderConversationWorkspace(view) {
  const { session, draft, thread, conversations, messages, references, linkedRequirements, linkedTasks,
    discussionRoles, executionRoles, project, locked, available, plan, getThreadStatus } = view;
  const disabled = locked || !available ? 'disabled' : '';
  const providerName = draft.provider === 'claude' ? 'Claude Code' : 'Codex';
  const roleName = discussionRoles.find(role => role.id === draft.roleId)?.name || '默认角色';
  const iconButton = (icon, action, label, classes = '') => `<button type="button" class="ico ${classes}" data-action="${action}" aria-label="${label}" title="${label}">${conversationIcon(icon)}</button>`;
  return `<div class="conversation harbor-conversation-shell ${session.contextOpen ? 'contextOpen' : ''} ${session.railHidden ? 'railHidden' : ''} ${session.railOpen ? 'railOpen' : ''}">
    <section class="chatRail" aria-label="项目会话"><div class="railTop"><div class="btw"><h1>${session.archived ? '已归档' : 'AI 对话'}</h1>${iconButton('panel-left-close', 'rail', '收起会话列表')}</div><button type="button" class="btn ${session.archived ? '' : 'primary'} full" data-action="${session.archived ? 'archive-list' : 'new'}" ${session.archived ? '' : disabled}>${conversationIcon(session.archived ? 'messages-square' : 'plus')}${session.archived ? '返回全部会话' : '新建对话'}</button><label class="historyFind">${conversationIcon('search')}<input type="search" data-conversation-search aria-label="搜索对话" placeholder="搜索对话…" value="${escapeHtml(session.search || '')}" autocomplete="off"></label></div><div class="chatHistory" data-thread-list>${renderConversationThreadList(conversations, session, getThreadStatus)}</div><div class="archiveBase"><div class="harborScene"></div><button type="button" data-action="archive-list">${conversationIcon(session.archived ? 'messages-square' : 'archive')}${session.archived ? '全部会话' : '已归档'}<span class="grow"></span><span class="count">${conversations.filter(item => Boolean(item.archived) !== Boolean(session.archived)).length}</span></button></div></section>
    <button type="button" class="railShade" data-action="rail-close" aria-label="收起会话列表"></button>
    <div class="chatMain"><div class="chatTop"><div class="row grow g8">${iconButton('messages-square', 'rail', '显示会话列表', 'reopenRail')}<h2 class="clip">${escapeHtml(thread?.title || '新对话')}</h2>${thread ? iconButton('pencil', 'rename-thread', '重命名对话', 'titleEdit') : ''}</div><div class="row g6">${iconButton('square-pen', 'new', '新建对话', 'reopenRail')}<button type="button" class="contextBtn ${session.contextOpen ? 'open' : ''}" data-action="context" aria-label="对话上下文" aria-expanded="${Boolean(session.contextOpen)}">${conversationIcon('panel-right')}<span>上下文</span>${references.length ? `<span class="count">${references.length}</span>` : ''}</button>${thread ? iconButton('ellipsis', 'manage-thread', '更多会话操作') : ''}</div></div>
    <div class="reading"><div class="turns" data-history role="log" aria-label="对话记录"><div class="turnBody ${messages.length ? '' : 'isEmpty'}">${messages.length ? renderConversationTurns({ messages, requirements: linkedRequirements, tasks: linkedTasks, locked }) : `<div class="chatStart">${conversationRobot(64)}<h2>今天想解决什么问题？</h2><p>${available ? `与归栈助手讨论 <b>${escapeHtml(project.name)}</b>，再把方案转成任务。` : '选择本地项目后，即可讨论目标、整理需求。'}</p><div class="quickStart">${[['查看任务进度', 'activity'], ['分析任务依赖', 'git-branch'], ['准备验收清单', 'list-todo']].map(([label, icon], index) => `<button type="button" class="btn chip" data-prompt="${index}" ${disabled}>${conversationIcon(icon)}${label}</button>`).join('')}</div>${!available ? '<button type="button" class="btn primary" data-action="pick-project">选择本地仓库</button>' : ''}</div>`}
    ${session.pending ? `<div class="botTurn" role="status"><div class="robotAvatar">${conversationRobot()}</div><div class="botBody"><div class="speaker"><b>归栈助手</b><small>等待真实回复…</small></div></div></div>` : ''}
    ${draft.task ? `<form data-task class="conversation-task-form"><h3>确认快速任务</h3><p>确认入队不等于授权执行。</p><label>任务标题<input name="title" aria-label="任务标题" value="${escapeHtml(draft.task.title)}" required></label><label>执行指令<textarea name="prompt" aria-label="执行指令" rows="5" required>${escapeHtml(draft.task.prompt)}</textarea></label><label>执行角色<select name="roleId"><option value="">不选择角色</option>${executionRoles.map(role => `<option value="${escapeHtml(role.id)}" ${draft.task.roleId === role.id ? 'selected' : ''}>${escapeHtml(role.name)} v${role.version}</option>`).join('')}</select></label><div class="row"><button class="btn primary" ${disabled}>确认入队，不启动</button><button type="button" class="btn" data-action="cancel">取消</button></div></form>` : ''}
    </div></div><button type="button" class="bottomJump" data-action="latest" aria-label="回到最新消息" hidden>${conversationIcon('chevron-down')}最新消息</button></div>
    <div class="writeZone"><div class="writeInner"><form class="composeNew" data-chat><div class="chatMenu" data-chat-menu hidden></div><div class="quoteRow" data-quote-list>${draft.references.map(reference => renderConversationReferenceToken(reference, true)).join('')}</div><textarea name="content" aria-label="对话内容" placeholder="输入消息，使用 @ 引用任务或需求…" rows="2" maxlength="100000" ${disabled}>${escapeHtml(draft.content)}</textarea><div class="btw chatToolbar"><div class="row g6 grow"><button type="button" class="addQuote" data-action="references" aria-label="引用任务或需求" ${disabled}>${conversationIcon('plus')}</button><i class="sep"></i><button type="button" class="composerSelect" data-action="models" aria-label="切换模型和工具" ${disabled}>${conversationProviderIcon(draft.provider)}<span class="clip">${providerName}${draft.model ? ` · ${escapeHtml(draft.model)}` : ''}</span>${conversationIcon('chevron-down', 'mut')}</button><button type="button" class="composerSelect" data-action="roles" aria-label="选择讨论角色" ${disabled}>${conversationIcon('user-round')}<span class="clip">${escapeHtml(roleName)}</span>${conversationIcon('chevron-down', 'mut')}</button></div><button type="submit" class="sendMsg" aria-label="发送" title="发送消息" ${disabled || !draft.content.trim() && !draft.references.length ? 'disabled' : ''}>${conversationIcon('send')}</button></div>
    <select name="provider" hidden aria-label="对话工具"><option value="codex" ${draft.provider === 'codex' ? 'selected' : ''}>Codex</option><option value="claude" ${draft.provider === 'claude' ? 'selected' : ''}>Claude Code</option></select><input name="model" value="${escapeHtml(draft.model)}" hidden><select name="roleId" hidden aria-label="对话角色"><option value="">默认角色</option>${discussionRoles.map(role => `<option value="${escapeHtml(role.id)}" ${draft.roleId === role.id ? 'selected' : ''}>${escapeHtml(role.name)}</option>`).join('')}</select></form><div class="composeMeta"><span>${conversationIcon('shield-check')}${session.pending ? '正在请求模型，请稍候' : locked && available ? '当前只读，等待项目操作结束' : available ? '每轮发送前授权 · 不读取源码或执行任务' : '界面预览 · 不会调用真实模型'}</span><span>Enter 发送　Shift + Enter 换行</span></div></div></div></div>
    <button type="button" class="ctxShade" data-action="context-close" aria-label="收起上下文"></button>
    <section class="contextSheet conversation-context-rail" id="conversationContext" aria-label="对话上下文" ${session.contextOpen ? '' : 'hidden'}><div class="btw"><h3>对话上下文</h3>${iconButton('x', 'context', '关闭上下文')}</div><div class="ctxBody"><div class="ctxBlock"><small>当前项目</small><div class="row">${conversationIcon('folder', 'ac')}<b>${escapeHtml(project?.name || '未选择本地项目')}</b></div><div class="meta">${conversationIcon('git-branch')}${escapeHtml(project?.branch || '未选择分支')}</div></div><div class="ctxBlock"><small>对话配置</small><div class="row">${conversationProviderIcon(draft.provider)}${providerName}</div><div class="meta flow">${escapeHtml(draft.model || 'CLI 默认')}</div><div class="row">${conversationIcon('user-round')}${escapeHtml(roleName)}</div></div><div class="ctxBlock"><div class="btw"><small>关联内容 · ${references.length}</small>${iconButton('plus', 'references', '添加引用')}</div>${references.map(reference => `<button type="button" class="contextRef" data-action="open-reference" data-reference-type="${reference.type}" data-reference-id="${escapeHtml(reference.id)}"><span class="meta">${conversationIcon(reference.type === 'task' ? 'list-todo' : 'file-text')}${escapeHtml(reference.id)} · ${escapeHtml(reference.status || '')}</span><span class="flow">${escapeHtml(reference.title)}</span></button>`).join('') || '<p class="s13 mut">输入 @ 引用当前项目的任务或需求。</p>'}</div>
    ${plan ? `<div class="ctxBlock"><small>执行安排</small><p class="pre s13">${escapeHtml(plan.text)}</p>${plan.mixed ? '<p class="s13 yellow">队列含非本对话任务，请去任务中心核对。</p>' : `<button type="button" class="btn primary" data-action="start" ${disabled}>确认安排并预检</button>`}<button type="button" class="btn" data-action="queue">去任务中心</button></div>` : ''}<p class="s13 mut">只发送当前会话和主动引用的项目内容，不自动读取本地源码。</p></div></section></div>`;
}
