PNPM ?= npx --yes pnpm@10.34.10
SQLC ?= $(shell go env GOPATH)/bin/sqlc
CHECK_TEST_SCRIPT ?= test

.PHONY: check check-go check-ts sqlc api-types mock test-db

check: check-go check-ts

check-go:
	cd server && go vet ./... && go test -race ./...

check-ts:
	$(PNPM) lint
	$(PNPM) check:migrations
	$(PNPM) check:api
	$(PNPM) exec openapi-typescript docs/openapi.yaml -o packages/core/src/api/schema.d.ts --check
	$(PNPM) typecheck
	$(PNPM) $(CHECK_TEST_SCRIPT)

sqlc:
	cd server && "$(SQLC)" generate

api-types:
	$(PNPM) exec openapi-typescript docs/openapi.yaml -o packages/core/src/api/schema.d.ts

test-db:
	@test -n "$$AGENTHUB_TEST_DATABASE_URL" || (echo 'Set AGENTHUB_TEST_DATABASE_URL to a disposable PostgreSQL 17 database' && exit 1)
	cd server && go test -count=1 -v ./cmd/migrate

mock:
	$(PNPM) mock
