#!/usr/bin/env bash
# Usage: image-tags.sh <tag> <newline-separated existing tags>
# Prints the image tags to push for a release tag, one per line.
# `latest` is printed only when <tag> is the highest v<semver> in the existing tags.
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
echo "$image:$v"
echo "$image:${v%.*}"
echo "$image:${v%%.*}"

highest=$(printf '%s\n' "$existing" | grep -E "$re" | sort -V | tail -n 1 || true)
if [ "$highest" = "$tag" ]; then
  echo "$image:latest"
fi
