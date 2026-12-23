package main

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestMigrationRoundTrip(t *testing.T) {
	databaseURL := os.Getenv("AGENTHUB_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set AGENTHUB_TEST_DATABASE_URL to a disposable PostgreSQL database")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	connection, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close(context.Background())
	if _, err := connection.Exec(ctx, `CREATE SCHEMA agenthub_migration_test`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		cleanup, err := pgx.Connect(cleanupCtx, databaseURL)
		if err != nil {
			t.Error(err)
			return
		}
		defer cleanup.Close(cleanupCtx)
		if _, err := cleanup.Exec(cleanupCtx, `DROP SCHEMA agenthub_migration_test CASCADE`); err != nil {
			t.Error(err)
		}
	})
	config, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	// URI/keyword DSNs both accept an explicit search_path in their own syntax.
	if _, err := connection.Exec(ctx, `SET search_path TO agenthub_migration_test`); err != nil {
		t.Fatal(err)
	}
	config.RuntimeParams["search_path"] = "agenthub_migration_test"
	driver, err := openConfiguredMigrations(config)
	if err != nil {
		t.Fatal(err)
	}
	defer driver.Close()
	if err := driver.Up(); err != nil {
		t.Fatal(err)
	}
	var tables int
	if err := connection.QueryRow(ctx, `SELECT count(*) FROM information_schema.tables WHERE table_schema = current_schema() AND table_name <> 'schema_migrations'`).Scan(&tables); err != nil || tables != 14 {
		t.Fatalf("up: found %d business tables, query error: %v", tables, err)
	}
	var indexValid bool
	if err := connection.QueryRow(ctx, `SELECT indisvalid FROM pg_index WHERE indexrelid = 'agent_task_queue_claim_idx'::regclass`).Scan(&indexValid); err != nil || !indexValid {
		t.Fatalf("claim index is invalid or missing: %v", err)
	}
	if err := driver.Down(); err != nil {
		t.Fatal(err)
	}
	if err := connection.QueryRow(ctx, `SELECT count(*) FROM information_schema.tables WHERE table_schema = current_schema() AND table_name <> 'schema_migrations'`).Scan(&tables); err != nil || tables != 0 {
		t.Fatalf("down: found %d business tables, query error: %v", tables, err)
	}
}
