#!/usr/bin/env bash
# Upgrade test for curia#3054.
#
# A database created on the Debian 12 postgres image, then started on the current
# image, must have its text indexes rebuilt and its collation version refreshed by
# the repair Curia runs at boot. tests/integration/collation-repair.test.ts covers
# the failure paths with a simulated version; this uses two real images and one
# kept volume, as an upgrading install does.
#
# Requires Docker and installed node_modules. Run: bash tests/docker/test-collation-upgrade.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# The Debian 12 base that curia-postgres shipped on through v0.46.
OLD_IMAGE="pgvector/pgvector:pg16-bookworm@sha256:074426f828739ebf16d1f67451d784117337662be1b699f255346cfbfbb7f281"
NEW_IMAGE="curia-postgres-collation-test:$$"
CONTAINER="curia-pg-collation-$$"
VOLUME="curia-pg-collation-vol-$$"

cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  docker rmi "$NEW_IMAGE" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
  echo "  FAIL: $*" >&2
  docker logs "$CONTAINER" 2>&1 | tail -30 >&2 || true
  exit 1
}
# Warnings go to stderr, so a mismatch never pollutes a value read here.
sql() { docker exec "$CONTAINER" psql -h 127.0.0.1 -U curia -d curia -tAc "$1" 2>/dev/null; }

start() {
  docker run -d --name "$CONTAINER" -v "$VOLUME:/var/lib/postgresql/data" -p 127.0.0.1::5432 \
    -e POSTGRES_DB=curia -e POSTGRES_USER=curia -e POSTGRES_PASSWORD=collationtest \
    "$1" postgres -c shared_preload_libraries="$2" >/dev/null
  local i
  # Over TCP, which the first-init server does not listen on (curia#1350).
  for ((i = 1; i <= 60; i++)); do
    if [ "$(sql 'select 1' || true)" = 1 ]; then return 0; fi
    sleep 1
  done
  fail "$1 did not accept connections within 60s"
}
repair() {
  local port
  port="$(docker port "$CONTAINER" 5432/tcp | head -1 | sed 's/.*://')"
  DATABASE_URL="postgres://curia:collationtest@127.0.0.1:$port/curia" \
    "$REPO_ROOT/node_modules/.bin/tsx" "$REPO_ROOT/scripts/repair-collation.ts"
}
stale() { sql "select count(*) from pg_database where datcollversion <> pg_database_collation_actual_version(oid)"; }
# What a new connection prints, warnings included.
connect_output() { docker exec "$CONTAINER" psql -h 127.0.0.1 -U curia -d curia -tAc 'select 1' 2>&1; }
filenode() { sql "select pg_relation_filenode('$1')"; }

echo "==> Building curia-postgres image..."
docker build -f "$REPO_ROOT/docker/postgres.Dockerfile" -t "$NEW_IMAGE" "$REPO_ROOT" >/dev/null

echo "==> Creating a database on the Debian 12 image..."
start "$OLD_IMAGE" ''
sql "create table people (id uuid primary key default gen_random_uuid(), name text);
     create unique index people_name on people (name);
     insert into people (name) select 'n-' || n from generate_series(1, 1000) n" >/dev/null
[ "$(stale)" = 0 ] || fail "the old image already reports a mismatch"
docker stop "$CONTAINER" >/dev/null
docker rm "$CONTAINER" >/dev/null

echo "==> Starting it on the current image..."
start "$NEW_IMAGE" pgaudit
[ "$(stale)" = 3 ] || fail "expected curia, postgres and template1 to be stale, got $(stale): do the two images still differ?"
[[ "$(connect_output)" == *'collation version mismatch'* ]] || fail "a stale database should warn on connect"
name_before="$(filenode people_name)"; id_before="$(filenode people_pkey)"

repair || fail "the repair failed"
[ "$(stale)" = 0 ] || fail "$(stale) databases are still stale after the repair"
[ "$(filenode people_name)" != "$name_before" ] || fail "the text index was not rebuilt"
[ "$(filenode people_pkey)" = "$id_before" ] || fail "the uuid index was rebuilt; only text indexes should be"
[[ "$(connect_output)" != *'collation version mismatch'* ]] || fail "a new connection still warns about the collation version"
echo "  PASS: text indexes rebuilt, versions refreshed, no warning"

name_after="$(filenode people_name)"
repair || fail "the second run failed"
[ "$(filenode people_name)" = "$name_after" ] || fail "a second run rebuilt the index again"
echo "  PASS: a second run rebuilds nothing"

echo "COLLATION UPGRADE TEST PASSED"
