package main

import (
	"errors"
	"fmt"
	"os"

	"github.com/agenthub/agenthub/server/migrations"
	"github.com/golang-migrate/migrate/v4"
	postgres "github.com/golang-migrate/migrate/v4/database/pgx/v5"
	"github.com/golang-migrate/migrate/v4/source/iofs"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
)

func openMigrations(databaseURL string) (*migrate.Migrate, error) {
	config, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		return nil, errors.New("invalid PostgreSQL connection string")
	}
	return openConfiguredMigrations(config)
}

func openConfiguredMigrations(config *pgx.ConnConfig) (*migrate.Migrate, error) {
	database := stdlib.OpenDB(*config)
	driver, err := postgres.WithInstance(database, &postgres.Config{})
	if err != nil {
		_ = database.Close()
		return nil, err
	}
	source, err := iofs.New(migrations.Files, ".")
	if err != nil {
		_ = driver.Close()
		return nil, err
	}
	return migrate.NewWithInstance("iofs", source, "pgx5", driver)
}

func run(action, databaseURL string) (retErr error) {
	if action != "up" && action != "down" {
		return errors.New("usage: migrate up | down (roll back one migration)")
	}
	if databaseURL == "" {
		return errors.New("DATABASE_URL is required")
	}
	runner, err := openMigrations(databaseURL)
	if err != nil {
		return err
	}
	defer func() {
		sourceErr, databaseErr := runner.Close()
		retErr = errors.Join(retErr, sourceErr, databaseErr)
	}()
	if action == "up" {
		err = runner.Up()
	} else {
		err = runner.Steps(-1)
	}
	if errors.Is(err, migrate.ErrNoChange) {
		return nil
	}
	return err
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: migrate up | down (roll back one migration)")
		os.Exit(2)
	}
	if err := run(os.Args[1], os.Getenv("DATABASE_URL")); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
