#!/usr/bin/env bash
# Usage: image-tags.sh <tag> <newline-separated existing tags>
# Prints the image tags to push for a release tag, one per line.
# A floating tag never moves backwards: `X.Y` only when <tag> is the highest
# v<semver> in X.Y.*, `X` only when highest in X.*, `latest` only when highest overall.
set -euo pipefail

tag="${1:-}"
existing="${2:-}"
image="${IMAGE:-ghcr.io/tibuntu/renovate-mcp}"
re='^v[0-9]+\.[0-9]+\.[0-9]+$'

if ! [[ "$tag" =~ $re ]]; then
  echo "refusing to publish: '$tag' is not a v<semver> release tag" >&2
  exit 1
fi

v="${tag#v}"
minor="${v%.*}"
major="${v%%.*}"

# Highest existing release tag starting with $1 ("" = any release).
highest() { printf '%s\n' "$existing" | grep -E "$re" | grep -F "$1" | sort -V | tail -n 1 || true; }

echo "$image:$v"
[ "$(highest "v$minor.")" = "$tag" ] && echo "$image:$minor"
[ "$(highest "v$major.")" = "$tag" ] && echo "$image:$major"
[ "$(highest "")" = "$tag" ] && echo "$image:latest"
exit 0
