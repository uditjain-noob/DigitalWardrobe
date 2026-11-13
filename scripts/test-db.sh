#!/usr/bin/env bash
# Brings up the compose services if they are down, creates the test
# database, and runs migrations against it. Run by `npm test` before
# `vitest run`.
set -euo pipefail
cd "$(dirname "$0")/.."

PG_USER="wardrobe"

# `TEST_SUFFIX` gives one test run its own database and its own object-store
# bucket, so two suites can run at once without destroying each other.
#
# Unset, everything below is exactly what it was: `wardrobe_test` and
# `wardrobe-test`. Set to e.g. `_a`, it becomes `wardrobe_test_a` and
# `wardrobe-test-a`.
#
# Both halves are needed, and the bucket is the half that is easy to forget.
# Two runs sharing a bucket but holding separate databases recreate H22
# between themselves: every object written by run A has no row in run B's
# database, so B's `reclaimOrphanedPhotoObjects` correctly identifies them as
# orphans and deletes them — and A fails in a way that looks like flakiness.
# That bug cost real time once already; it is not worth meeting again between
# two agents.
TEST_SUFFIX="${TEST_SUFFIX:-}"
TEST_DB_NAME="wardrobe_test${TEST_SUFFIX}"
# Buckets cannot contain underscores, so the suffix is dashed for the bucket.
TEST_BUCKET="wardrobe-test${TEST_SUFFIX//_/-}"
# Keep in sync with vitest.config.ts's DATABASE_URL fallback.
TEST_DATABASE_URL="postgres://${PG_USER}:wardrobe@localhost:5432/${TEST_DB_NAME}"

echo "test-db: ensuring postgres is up"
docker compose up -d postgres

# Required: tests/lib/storage/s3.test.ts asserts against real object
# storage (Garage locally; see docker-compose.yml's header comment for why
# Garage rather than MinIO). Unlike Task 1's best-effort treatment — written
# when no test exercised storage — a failure here now fails the harness.
echo "test-db: ensuring garage is up"
docker compose up -d garage
echo "test-db: provisioning garage buckets and access key (test bucket: ${TEST_BUCKET})"
S3_TEST_BUCKET="$TEST_BUCKET" docker compose up -d garage-init
docker compose wait garage-init

echo "test-db: waiting for postgres to accept connections"
until docker compose exec -T postgres pg_isready -U "$PG_USER" >/dev/null 2>&1; do
  sleep 0.5
done

echo "test-db: ensuring database '${TEST_DB_NAME}' exists"
if ! docker compose exec -T postgres psql -U "$PG_USER" -tAc \
  "select 1 from pg_database where datname = '${TEST_DB_NAME}'" | grep -q 1; then
  docker compose exec -T postgres psql -U "$PG_USER" -c "create database ${TEST_DB_NAME}"
fi

export DATABASE_URL="$TEST_DATABASE_URL"
export S3_BUCKET="$TEST_BUCKET"

# schema.ts is empty until Task 2, so drizzle/meta/_journal.json (committed)
# lists zero migrations. drizzle-kit migrate no-ops cleanly against that —
# verified exit 0 — as long as the journal file exists; an entirely absent
# `drizzle/` directory makes it fail instead, which is why the empty journal
# is committed rather than left to be generated on the fly.
echo "test-db: running migrations"
npx drizzle-kit migrate
