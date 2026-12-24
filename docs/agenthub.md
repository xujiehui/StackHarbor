# AgentHub - Wave 0

AgentHub is an independent rebuild under development in the StackHarbor monorepo. It lives alongside [StackHarbor Desktop](../apps/stackharbor-desktop/README.md) and does not depend on or replace that app, its installer, or its persisted data. Its existing `@multica/*` packages, Go module, and protocol identifiers remain unchanged.

## Run from the monorepo root

Prerequisites: Node.js 20.19 or newer (22 LTS recommended), Go 1.26, and `make`. PostgreSQL 17 is needed only for database integration tests.

```sh
npx --yes pnpm@10.34.10 install --frozen-lockfile
make check
make mock
```

`make mock` listens only on `127.0.0.1:8787`. Try `curl http://127.0.0.1:8787/api/issues`. This is a fixture server, not the production control plane. It has no real login, database writes, job execution, or repository access.

Run the synthetic streaming backend separately:

```sh
cd server
go run ./cmd/multica demo
```

## Contracts and verification

- [OpenAPI](openapi.yaml) and the generated `packages/core/src/api/schema.d.ts` define the initial REST surface. Some Wave 1 routes only declare methods and responses; their DTOs still need to be finalized before implementation. `make api-types` regenerates the frontend contract.
- [Daemon wire rules](daemon-protocol.md) and `server/pkg/protocol` define WS/RPC frames, recovery semantics, and capability negotiation.
- `server/migrations` and `server/pkg/db/queries` define PostgreSQL schema and tenant-scoped SQL primitives. Install `sqlc` with `go install github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1`, then use `make sqlc` to regenerate the pgx code. Set `AGENTHUB_TEST_DATABASE_URL` to a disposable PostgreSQL 17 database and run `make test-db` for forward and rollback checks.
- `server/pkg/agent` and `server/internal/daemon/execenv` define execution and workspace interfaces. The fixture backend starts no subprocesses. The real worktree implementation and Provider adapters belong to Wave 1.
- `.github/workflows/contracts.yml` runs the gates at the repository root. No remote repository or CI run is required for `make check`.

## Document reconciliation

- Architecture section 3.3 labels admission as 17 codes but names 18. This workspace preserves all 18 named codes and checks the Go and OpenAPI vocabularies for drift.
- The roadmap calls for 12 M1 tables, while architecture section 2.2 shows 10 tables including two M2 tables. `001_init` retains its eight M1 tables and adds the user, PAT, daemon token, and transcript persistence required by the PRD. `003_team_contract` records the two M2 tables separately without enabling their features.
- StackHarbor Desktop has macOS, Windows, and Linux x64 / ARM64 build targets, with macOS-only controlled-role isolation documented in `apps/stackharbor-desktop/docs/platforms.md`. AgentHub still has no desktop build; its own runtime and minimum OS need a decision at the Desktop milestone.

## Next milestone

Wave 1 starts with authentication and workspace isolation, then Issue admission, the task queue, the local daemon and provider adapters, and the Web UI. Gate 1 is a real dispatch-to-review flow with an explicit human transition to `done`; this Wave 0 workspace does not claim that gate.
