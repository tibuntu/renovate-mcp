#!/usr/bin/env bash
# Checks scripts/image-tags.sh: tag validation and that no floating tag moves backwards.
set -u
cd "$(dirname "$0")/.."

check() { got=$(scripts/image-tags.sh "$1" "$2" | tr '\n' ' '); [ "$got" = "$3" ] || { echo "$1: got '$got' want '$3'"; exit 1; }; }
I=ghcr.io/tibuntu/renovate-mcp
check v3.0.0 $'v2.3.1\nv3.0.0'           "$I:3.0.0 $I:3.0 $I:3 $I:latest "
check v2.3.2 $'v2.3.1\nv2.3.2\nv3.0.0'   "$I:2.3.2 $I:2.3 $I:2 "
check v3.0.1 $'v3.0.0\nv3.0.1\nv3.0.10'  "$I:3.0.1 "
check v3.0.2 $'v3.0.2\nv3.1.0'           "$I:3.0.2 $I:3.0 "
check v3.0.10 $'v3.0.9\nv3.0.10'         "$I:3.0.10 $I:3.0 $I:3 $I:latest "
for bad in main 3.0.0 v3.0 v3.0.0-rc.1 ''; do
  if scripts/image-tags.sh "$bad" "" >/dev/null 2>&1; then echo "accepted '$bad'"; exit 1; fi
done
echo "image tag checks passed"
