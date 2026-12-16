#!/usr/bin/env bash
# Render the plain kubectl manifests in manifests/ from chart/.
#
# chart/ is the source of truth; manifests/ is generated and committed so the
# `kubectl apply -f <raw URL>` install path keeps working. `kubectl apply`
# users edit RENOVATE_PLATFORM, the allowlist and the Secret name.
# CI (.github/workflows/helm.yaml) fails if they drift.
#
# Usage: scripts/render-manifests.sh
set -euo pipefail

cd "$(dirname "$0")/.."

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

rm -f manifests/*.yaml
mkdir -p manifests
helm template renovate-mcp chart \
  --namespace renovate-mcp \
  --set config.platform=github \
  --set existingSecret=renovate-mcp \
  --output-dir "$out" >/dev/null

for f in "$out"/renovate-mcp/templates/*.yaml; do
  # Strip helm's document separator and provenance comment. The command
  # substitution also drops trailing blank lines, keeping end-of-file-fixer happy.
  printf '%s\n' "$(sed -e '1{/^---$/d;}' -e '/^# Source: /d' "$f")" \
    >"manifests/$(basename "$f")"
done
echo "rendered manifests/"
