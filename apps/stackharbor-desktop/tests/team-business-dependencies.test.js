'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mergeTeamResults } = require('../src/team-merge');

test('a saved business dependency can carry a report across collaborations, but unrelated or relabeled sources cannot', async () => {
  const source = { id: 'previous-report', status: 'ready_for_review', collaborationId: 'previous-team', reportOnly: true,
    artifact: { id: 'approved-artifact', summary: 'Approved prior-team report.' } };
  const recipient = { id: 'next-team', collaborationId: 'next-collaboration', dependsOn: [source.id] };
  const queue = { tasks: [source, recipient] };
  const engine = { loadState: () => ({ repositories: { '/repo': { queue } } }) };
  const options = { taskId: recipient.id, collaborationId: recipient.collaborationId };
  const result = await mergeTeamResults(engine, '/repo', [source], options);
  assert.equal(result.reportOnly, true);
  assert.match(result.summary, /Approved prior-team report/);
  recipient.dependsOn = [];
  await assert.rejects(mergeTeamResults(engine, '/repo', [source], options), /another collaboration/);
  recipient.dependsOn = [source.id];
  await assert.rejects(mergeTeamResults(engine, '/repo', [{ ...source, collaborationId: recipient.collaborationId }], options), /persisted owner/);
});
