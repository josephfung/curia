#!/usr/bin/env bash
# The hang watchdog must end the container, not only the hung process (#2270).
#
# Docker's restart policy acts when PID 1 exits. The image's PID 1 is tsx, with Curia as its
# child, so a SIGKILL from the watchdog restarts Curia only while tsx exits with its child.
# This runs the image's own copy of the watchdog under that same tsx entry point, blocks the
# main thread with a microtask loop (as in #2255), and expects the container to restart and
# the hang record to still be there. No database or config needed.
#
# Requires Docker. Usage:
#   bash tests/docker/test-hang-watchdog.sh <image>
set -euo pipefail

IMAGE="${1:?usage: test-hang-watchdog.sh <image>}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NAME="curia-hang-test-$$"

trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT

# /tmp is a tmpfs, as in some deployments, so a record kept there would not survive.
docker run -d --name "$NAME" --restart unless-stopped --tmpfs /tmp:mode=1777 \
  -e WATCHDOG_SRC=/app/src \
  -v "$REPO_ROOT/tests/fixtures/hang-watchdog/wedge.ts:/app/wedge.ts:ro" \
  "$IMAGE" ./node_modules/.bin/tsx wedge.ts wedge /app/.curia-hang.json 2000 0 >/dev/null

for _ in $(seq 1 45); do
  logs="$(docker logs "$NAME" 2>&1)"
  if [[ "$logs" == *'boot record=true'* ]]; then
    echo "PASS: the container restarted after the hang, and the record survived"
    exit 0
  fi
  sleep 1
done
echo "FAIL: no restart with a hang record within 45s (restarts: $(docker inspect -f '{{.RestartCount}}' "$NAME"))" >&2
docker logs "$NAME" 2>&1 | tail -30 >&2
exit 1
