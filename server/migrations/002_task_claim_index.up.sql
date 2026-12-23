CREATE INDEX CONCURRENTLY IF NOT EXISTS agent_task_queue_claim_idx
    ON agent_task_queue (workspace_id, runtime_id, priority DESC, available_at, id)
    WHERE status = 'queued';
