#!/usr/bin/env bash
# Checks scripts/bump-chart-app-version.sh in a temp copy; the working tree is never modified.
set -euo pipefail
cd "$(dirname "$0")/.."

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
cp -R chart manifests scripts "$work/"
cur=$(grep -m1 '^appVersion:' chart/Chart.yaml | awk '{print $2}' | tr -d '"')
ver=$(grep -m1 '^version:' chart/Chart.yaml | awk '{print $2}')
next="${cur%.*}.$(( ${cur##*.} + 1 ))"
[ "$("$work/scripts/bump-chart-app-version.sh" "$cur")" = "unchanged" ]
[ "$("$work/scripts/bump-chart-app-version.sh" "0.0.1")" = "unchanged" ]
diff -r chart "$work/chart" && diff -r manifests "$work/manifests"
[ "$("$work/scripts/bump-chart-app-version.sh" "$next")" = "changed" ]
grep -q "^appVersion: \"$next\"$" "$work/chart/Chart.yaml"
grep -q "^version: ${ver%.*}.$(( ${ver##*.} + 1 ))$" "$work/chart/Chart.yaml"
grep -q "renovate-mcp:$next" "$work/manifests/deployment.yaml"
grep -q "^## ${ver%.*}.$(( ${ver##*.} + 1 ))$" "$work/chart/CHANGELOG.md"
grep -q "renovate-mcp $next" "$work/chart/CHANGELOG.md"
# test-chart.sh must pass against the bumped copy
"$work/scripts/test-chart.sh" >/dev/null
for bad in '' v3.0.0 3.0 latest; do
  if "$work/scripts/bump-chart-app-version.sh" "$bad" >/dev/null 2>&1; then echo "accepted '$bad'"; exit 1; fi
done
echo "bump checks passed"
