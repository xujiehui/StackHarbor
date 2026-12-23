export const issue = {
  id: '018f0000-0000-7000-8000-000000000001',
  workspace_id: '018f0000-0000-7000-8000-000000000002',
  number: 1,
  identifier: 'DEMO-1',
  title: 'Review the example changes',
  description: 'Synthetic fixture; not associated with a real repository.',
  status: 'todo',
  creator_type: 'member',
  creator_id: '018f0000-0000-7000-8000-000000000003',
  assignee_type: 'agent',
  assignee_id: '018f0000-0000-7000-8000-000000000004',
};

export const claimedTask = {
  task_id: '018f0000-0000-7000-8000-000000000005',
  workspace_id: issue.workspace_id,
  agent_id: issue.assignee_id,
  runtime_id: '018f0000-0000-7000-8000-000000000006',
  provider: 'fake',
  prompt: 'Review the example changes',
  task_token: 'mat_mock_fixture_not_a_credential',
  dispatched_at: '2026-12-01T00:00:00Z',
};

export const dispatch = { outcome: 'accepted', reason_code: 'queued', task_id: claimedTask.task_id };
export const daemonAuthorization = 'Bearer mdt_mock_fixture_not_a_credential';
