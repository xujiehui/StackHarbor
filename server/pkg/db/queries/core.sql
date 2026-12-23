-- name: GetWorkspaceBySlug :one
SELECT id, slug, name FROM workspace WHERE slug = sqlc.arg(slug);

-- name: GetMembership :one
SELECT id, role FROM member
WHERE workspace_id = sqlc.arg(workspace_id) AND user_id = sqlc.arg(user_id);

-- name: NextIssueNumber :one
UPDATE workspace SET issue_seq = issue_seq + 1, updated_at = now()
WHERE id = sqlc.arg(workspace_id) RETURNING issue_seq;

-- name: GetIssueByIdentifier :one
SELECT * FROM issue WHERE workspace_id = sqlc.arg(workspace_id) AND identifier = sqlc.arg(identifier);

-- name: LockAgentForDispatch :one
SELECT id, runtime_id, max_concurrency FROM agent
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(agent_id) AND archived_at IS NULL
FOR NO KEY UPDATE;

-- name: LockWorkspaceForDispatch :one
SELECT id FROM workspace WHERE id = sqlc.arg(workspace_id) FOR KEY SHARE;

-- name: LockIssueForDispatch :one
SELECT id FROM issue WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(issue_id) FOR KEY SHARE;

-- name: LockRuntimeForDispatch :one
SELECT id FROM agent_runtime WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(runtime_id) FOR KEY SHARE;

-- name: ListQueueCandidates :many
SELECT id, agent_id, runtime_id FROM agent_task_queue
WHERE workspace_id = sqlc.arg(workspace_id) AND runtime_id = ANY(sqlc.arg(runtime_ids)::uuid[])
    AND status = 'queued' AND available_at <= now()
ORDER BY priority DESC, available_at, id LIMIT sqlc.arg(max_candidates);

-- name: LockTaskClaimGeneration :one
SELECT id, agent_id, issue_id FROM agent_task_queue
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(task_id)
    AND runtime_id = sqlc.arg(runtime_id) AND dispatched_at = sqlc.arg(dispatched_at)
    AND status = 'dispatched'
FOR SHARE;

-- name: ListTaskMessagesAfter :many
SELECT seq, kind, payload, created_at FROM task_message
WHERE workspace_id = sqlc.arg(workspace_id) AND task_id = sqlc.arg(task_id) AND seq > sqlc.arg(after_seq)
ORDER BY seq LIMIT sqlc.arg(page_size);
