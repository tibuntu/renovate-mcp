#!/usr/bin/env bash
# Smoke-test a built renovate-mcp service image. Usage: scripts/smoke-test-image.sh <image>
set -euo pipefail

image="${1:?usage: scripts/smoke-test-image.sh <image>}"
name="renovate-mcp-smoke-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

run_case() {
  echo "== running as $1, read-only root, tmpfs /tmp"
  docker run -d --name "$name" --user "$1" --read-only --tmpfs /tmp \
    -p 127.0.0.1:18080:8080 \
    -e RENOVATE_PLATFORM=github -e RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true "$image" >/dev/null
  node scripts/smoke-test-service.mjs http://127.0.0.1:18080 || { docker logs "$name"; exit 1; }
  start=$(date +%s); docker stop -t 20 "$name" >/dev/null; took=$(( $(date +%s) - start ))
  [ "$took" -lt 10 ] || { echo "docker stop took ${took}s"; exit 1; }
  docker rm "$name" >/dev/null
}

run_case 1000:1000
run_case 12345:0

echo "== refusal without RENOVATE_PLATFORM"
rc=0
err=$(docker run --rm "$image" 2>&1 >/dev/null) || rc=$?
[ "$rc" -eq 1 ] || { echo "expected exit 1, got $rc: $err"; exit 1; }
case "$err" in *RENOVATE_PLATFORM*) ;; *) echo "stderr lacks RENOVATE_PLATFORM: $err"; exit 1 ;; esac

echo "image smoke test passed"
