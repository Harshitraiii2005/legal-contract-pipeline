package db

import (
	"context"
	"os"
	"regexp"
	"testing"

	"github.com/jackc/pgx/v4/pgxpool"
)

func TestMigrationNamesAreOrderedAndNumbered(t *testing.T) {
	names, err := MigrationNames()
	if err != nil {
		t.Fatal(err)
	}
	if len(names) < 2 {
		t.Fatalf("expected at least 2 migrations, got %v", names)
	}
	pattern := regexp.MustCompile(`^\d{3}_[a-z0-9_]+\.sql$`)
	seen := map[string]bool{}
	for _, n := range names {
		if !pattern.MatchString(n) {
			t.Errorf("migration %q must look like 001_name.sql", n)
		}
		if seen[n[:3]] {
			t.Errorf("duplicate migration number %s", n[:3])
		}
		seen[n[:3]] = true
	}
}

// Runs against a real Postgres (with pgvector) when TEST_DATABASE_URL is set,
// e.g. the compose database. Applying twice proves the runner is idempotent.
func TestMigrateAgainstPostgres(t *testing.T) {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	for i := 0; i < 2; i++ {
		if err := Migrate(ctx, pool); err != nil {
			t.Fatalf("run %d: %v", i+1, err)
		}
	}
	var n int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM lexai.schema_migrations").Scan(&n); err != nil {
		t.Fatal(err)
	}
	names, _ := MigrationNames()
	if n < len(names) {
		t.Fatalf("schema_migrations has %d rows, want >= %d", n, len(names))
	}
}
