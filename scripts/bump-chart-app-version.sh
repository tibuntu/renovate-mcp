#!/usr/bin/env bash
# Raise the chart's appVersion to <X.Y.Z>: bump the chart patch version, add a
# CHANGELOG entry and re-render manifests/. Prints "changed" or "unchanged"
# (the version is not newer than appVersion) on stdout; progress goes to stderr.
#
# Usage: scripts/bump-chart-app-version.sh <X.Y.Z>
set -euo pipefail

cd "$(dirname "$0")/.."

new=${1:-}
[[ "$new" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "usage: $0 <X.Y.Z> (got '$new')" >&2; exit 2; }

chart=chart/Chart.yaml
cur=$(grep -m1 '^appVersion:' "$chart" | awk '{print $2}' | tr -d '"')
if [ "$new" = "$cur" ] || [ "$(printf '%s\n%s\n' "$cur" "$new" | sort -V | tail -1)" != "$new" ]; then
  echo "appVersion $cur already covers $new" >&2
  echo unchanged
  exit 0
fi

ver=$(grep -m1 '^version:' "$chart" | awk '{print $2}')
next_ver="${ver%.*}.$(( ${ver##*.} + 1 ))"

sed -i.bak -e "s/^appVersion:.*/appVersion: \"$new\"/" -e "s/^version:.*/version: $next_ver/" "$chart"
rm "$chart.bak"

# Entry goes below the first heading ("# Changelog").
{
  head -n 1 chart/CHANGELOG.md
  printf '\n## %s\n\n- Deploy renovate-mcp %s by default.\n' "$next_ver" "$new"
  tail -n +2 chart/CHANGELOG.md
} >chart/CHANGELOG.md.new
mv chart/CHANGELOG.md.new chart/CHANGELOG.md

echo "appVersion $cur -> $new, chart $ver -> $next_ver" >&2
scripts/render-manifests.sh >/dev/null
echo changed
