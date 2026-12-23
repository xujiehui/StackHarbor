'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { dependencyIds, getQueueEligibility } = require('./renderer/local-shift');
const { redactSecrets } = require('./renderer/privacy');

const MAX_STEPS = 12;
const MAX_TASK_ID_LENGTH = 160;
const IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const COMPLETED_STATUSES = new Set(['ready_for_review', 'approved', 'merged', 'published']);
const CHILD_CONFIGURATION_FIELDS = [
  'provider', 'runtime', 'model', 'retries', 'timeoutMin', 'verifyCmd', 'priority', 'type',
  'plannedFiles', 'acceptanceCriteria', 'requirementId', 'requirementVersion', 'conversationId',
  'projectContext', 'developmentRules', 'baseBranch', 'baseRef',
  'roleProviderExplicit', 'modelExplicit',
];

function assertTaskId(identifier) {
  if (typeof identifier !== 'string' || identifier.length > MAX_TASK_ID_LENGTH || !TASK_ID_PATTERN.test(identifier)) {
    throw new Error('Team task IDs must be safe identifiers of at most 160 characters.');
  }
}

function validateSteps(parent) {
  const steps = parent.teamPlan?.steps;
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_STEPS) {
    throw new Error('A team plan must contain between 1 and 12 steps.');
  }
  if (parent.worktree || parent.sessionId || parent.processInfo || (parent.runs != null &&
      (!Array.isArray(parent.runs) || parent.runs.length))) {
    throw new Error('A team plan cannot expand a task with an existing worktree, session or runs.');
  }
  assertTaskId(parent.id);
  const index = new Map();
  for (const step of steps) {
    if (!step || typeof step.stepId !== 'string' || typeof step.roleId !== 'string' ||
        !IDENTIFIER_PATTERN.test(step.stepId) || !IDENTIFIER_PATTERN.test(step.roleId) ||
        index.has(step.stepId) || typeof step.title !== 'string' || !step.title.trim() || step.title.length > 1000 ||
        typeof step.prompt !== 'string' || step.prompt.length > 65536 || /\0/.test(step.title + step.prompt) ||
        !Array.isArray(step.dependsOn) || step.dependsOn.length > MAX_STEPS ||
        step.dependsOn.some(identifier => typeof identifier !== 'string') ||
        (step.roleVersion != null && (!Number.isSafeInteger(step.roleVersion) || step.roleVersion < 1))) {
      throw new Error('Invalid, duplicate or oversized team step.');
    }
    index.set(step.stepId, step);
  }
  const visiting = new Set();
  const visited = new Set();
  function visit(identifier) {
    if (visiting.has(identifier)) throw new Error('The team plan contains a dependency cycle.');
    if (visited.has(identifier)) return;
    const step = index.get(identifier);
    if (!step) throw new Error('The team plan references an unknown dependency.');
    visiting.add(identifier);
    for (const dependency of step.dependsOn) visit(dependency);
    visiting.delete(identifier);
    visited.add(identifier);
  }
  for (const identifier of index.keys()) visit(identifier);
  return steps;
}

function defaultChildId(parent, step) {
  const identifier = `${parent.id}:${step.stepId}`;
  if (identifier.length <= MAX_TASK_ID_LENGTH) return identifier;
  const suffix = createHash('sha256').update(JSON.stringify([parent.id, step.stepId])).digest('hex').slice(0, 24);
  return `${parent.id.slice(0, 96)}:step-${suffix}`;
}

// Allocation is optional; callbacks receive (parentTask, step) and must return a fresh safe ID.
function expandTeamTasks(tasks, allocateId = defaultChildId) {
  if (!Array.isArray(tasks) || typeof allocateId !== 'function') throw new Error('Invalid team task queue or ID allocator.');
  const occupiedIds = new Set();
  for (const task of tasks) {
    if (!task || typeof task.id !== 'string' || !task.id || occupiedIds.has(task.id)) {
      throw new Error('The queue contains a missing or duplicate task ID.');
    }
    occupiedIds.add(task.id);
  }
  const expanded = [];
  for (const original of tasks) {
    const parent = structuredClone(original);
    if (!parent.teamPlan || parent.collaborationExpanded) {
      expanded.push(parent);
      continue;
    }
    const steps = validateSteps(parent);
    const businessDependencies = dependencyIds(parent);
    if (businessDependencies.includes(parent.id)) throw new Error('A team task cannot depend on itself.');
    const childIds = new Map();
    for (const step of steps) {
      const identifier = allocateId(structuredClone(parent), structuredClone(step));
      assertTaskId(identifier);
      if (occupiedIds.has(identifier)) throw new Error(`The team child ID already exists: ${identifier}`);
      occupiedIds.add(identifier);
      childIds.set(step.stepId, identifier);
    }
    if (businessDependencies.some(identifier => [...childIds.values()].includes(identifier))) {
      throw new Error('Business dependencies cannot refer back to the team task children.');
    }
    const collaborationId = randomUUID();
    const configuration = {};
    // Only reusable configuration crosses role boundaries, never sessions, results or compiled permissions.
    for (const field of CHILD_CONFIGURATION_FIELDS) {
      if (Object.hasOwn(parent, field)) configuration[field] = structuredClone(parent[field]);
    }
    const children = steps.map(step => ({
      ...structuredClone(configuration), id: childIds.get(step.stepId), title: `${parent.title} / ${step.title}`,
      prompt: step.prompt, roleId: step.roleId, ...(step.roleVersion == null ? {} : { roleVersion: step.roleVersion }),
      collaborationId, parentTaskId: parent.id, stepId: step.stepId,
      dependsOn: step.dependsOn.length ? [...new Set(step.dependsOn.map(identifier => childIds.get(identifier)))] : [...businessDependencies],
      status: 'queued', attempt: 0, retries: parent.retries ?? 0,
    }));
    const nonLeaves = new Set(steps.flatMap(step => step.dependsOn));
    parent.dependsOn = [...new Set([...businessDependencies,
      ...steps.filter(step => !nonLeaves.has(step.stepId)).map(step => childIds.get(step.stepId))])];
    Object.assign(parent, { collaborationId, collaborationExpanded: true, teamMerge: true,
      mergeSourceIds: children.map(child => child.id), teamBusinessDependsOn: businessDependencies, roleId: '' });
    delete parent.roleVersion;
    expanded.push(parent, ...children);
  }
  return expanded;
}

function readSummary(task) {
  const summaries = [task.artifact?.summary, task.report?.summary, typeof task.report === 'string' ? task.report : '',
    task.summary, ...(Array.isArray(task.aiSummary) ? task.aiSummary : [task.aiSummary])];
  if (Array.isArray(task.artifacts)) summaries.push(...task.artifacts.map(artifact => artifact?.summary));
  return redactSecrets([...new Set(summaries.filter(summary => typeof summary === 'string' && summary.trim()))]
    .join('\n')).slice(0, 16384);
}

function getTeamEligibility(task, tasks, now = Date.now()) {
  if (!task.teamMerge && !task.parentTaskId) return getQueueEligibility(task, tasks, now);
  if (task.status === 'cooling_down' && task.cooldownUntil > now) return { waiting: true };
  if (!['queued', 'cooling_down'].includes(task.status)) return {};
  const index = tasks instanceof Map ? tasks : new Map(tasks.map(candidate => [candidate.id, candidate]));
  const baseRefs = [];
  const artifactInputs = [];
  for (const identifier of dependencyIds(task)) {
    const dependency = index.get(identifier);
    if (!dependency || !COMPLETED_STATUSES.has(dependency.status)) return { blocked: true };
    const summary = readSummary(dependency);
    const hasCommit = typeof dependency.commitSha === 'string' && Boolean(dependency.commitSha.trim());
    const reportOnly = dependency.reportOnly === true || dependency.outputType === 'report';
    const hasReport = Boolean(summary && (reportOnly || dependency.artifact || dependency.report || dependency.artifacts?.length));
    if ((!hasCommit && !hasReport) || (reportOnly && hasCommit)) return { blocked: true };
    if (hasCommit && !baseRefs.includes(dependency.commitSha)) baseRefs.push(dependency.commitSha);
    for (const sourceId of dependency.codeSourceIds || []) {
      const source = index.get(sourceId);
      if (!source?.commitSha || !COMPLETED_STATUSES.has(source.status)) return { blocked: true };
      if (!baseRefs.includes(source.commitSha)) baseRefs.push(source.commitSha);
    }
    if (summary) {
      const roleVersion = dependency.roleVersion ?? dependency.artifact?.roleVersion;
      artifactInputs.push({ id: dependency.id, summary,
        ...(dependency.artifact?.id ? { artifactId: dependency.artifact.id } : {}),
        ...(dependency.roleId || dependency.artifact?.roleId ? { role: dependency.roleId || dependency.artifact.roleId } : {}),
        ...(roleVersion == null ? {} : { roleVersion }),
        ...(dependency.stepId ? { stepId: dependency.stepId } : {}),
        ...(hasCommit ? { commitSha: dependency.commitSha } : {}),
      });
    }
  }
  const result = { ready: true, artifactInputs };
  if (baseRefs.length === 1) result.baseRef = baseRefs[0];
  // The scheduler must assemble divergent team bases, not call resolveDependencyBase().
  if (baseRefs.length > 1) Object.assign(result, { baseRefs, teamBaseRefs: [...baseRefs] });
  return result;
}

module.exports = { expandTeamTasks, getTeamEligibility };
