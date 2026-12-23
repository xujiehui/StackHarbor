-- M2 persistence reserved by architecture section 2.2.
CREATE TABLE task_supplement (
    id UUID PRIMARY KEY,
    workspace_id UUID NOT NULL,
    task_id UUID NOT NULL,
    author_type TEXT NOT NULL CHECK (author_type IN ('member', 'agent')),
    author_id UUID NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'delivered', 'failed')),
    failure_code TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sys_cron_executions (
    id UUID PRIMARY KEY,
    job_name TEXT NOT NULL,
    scope_kind TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    plan_time TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
    lease_token UUID NOT NULL,
    heartbeat_at TIMESTAMPTZ NOT NULL,
    attempt INT NOT NULL DEFAULT 1,
    last_error TEXT,
    UNIQUE (job_name, scope_kind, scope_id, plan_time)
);
