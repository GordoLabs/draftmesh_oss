#!/bin/sh
# Fail unless a server could pull and run this image: it exists, needs no sign-in and has an x86-64
# build. Deploying an image that is not there would replace a working server with a broken one.
#
#   scripts/ci/check-image.sh <image:tag>
set -eu
image="${1:?usage: scripts/ci/check-image.sh <image:tag>}"
manifest="$(docker manifest inspect --verbose "$image")" || {
  echo "$image cannot be pulled without signing in. Only commits on main have an image (image.yml)." >&2
  exit 1
}
printf '%s' "$manifest" | grep -q '"architecture": "amd64"' || { echo "$image has no x86-64 (amd64) build" >&2; exit 1; }
echo "$image can be deployed"
