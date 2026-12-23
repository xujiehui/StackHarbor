# Wave 0 Daemon wire protocol

- `GET /api/daemon/ws` authenticates with `Authorization: Bearer mdt_...`. Browser credentials are never put in WebSocket URLs. Browser subscriptions and daemon sockets are separate.
- Frames use `{ "type": "daemon:...", "payload": ... }`. The daemon sends `daemon:heartbeat` and receives `daemon:heartbeat_ack`; it uses `X-Client-Capabilities` on upgrade and confirms per-run capabilities at `StartTask`.
- `daemon:rpc_request` carries `request_id`, `method`, optional `body`, and optional `timeout_ms` to bound the handler context. `daemon:rpc_response` echoes `request_id` and returns HTTP-equivalent `status`, optional `body`, and optional `error`.
- `tasks.claim` reuses `POST /api/daemon/tasks/claim` payloads and result semantics. Partial successes return `200` with the successfully claimed tasks. `daemon:task_available` is a hint, not a task delivery.
- Reserve a local slot before a claim. HTTP fallback is allowed only before the WS request may have been written. If write/delivery is uncertain, do not immediately retry; the next recovery claim includes the held task IDs. Omit `held_task_ids` when not recovering, and send `[]` for a recovery claim holding no tasks.
- Daemon writes after claim use the generation tuple `(task_id, runtime_id, dispatched_at)`. Services must enforce the database lock order: `agent` then owner rows then queue; claim finalization uses `FOR SHARE` on the matching queue generation after authorizing the agent. The migration and SQL queries provide primitives, not the Wave 1 transaction implementation.
- Local worktree and supplement support are negotiated explicitly. Missing worktree support is not permission to modify a local checkout in place. A supplement must not be claimed when the turn is not ready, including whenever `SupplementReady` is absent.

The local fixture server only supports heartbeat, claim RPC/HTTP, and synthetic issue examples. It does not simulate retry, ownership, or a real queue, and its fixture tokens are never production credentials.
