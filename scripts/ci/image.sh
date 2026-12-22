#!/usr/bin/env bash
# Build the container image and push it to your registry. Used by deploy/ci/pipelines/image.yml,
# inside scripts/ci/run.sh --docker; the project's own CI never runs it.
#
#   scripts/ci/image.sh <image name without a tag> <commit sha> [git tag]
#
# Without a git tag it builds and pushes <image>:<commit sha>. With a git tag vX.Y.Z it gives the image
# already built from that commit the name <image>:X.Y.Z, so a release is the exact image you tried. It
# never moves `latest`: servers run a tag that keeps its meaning. Reads REGISTRY_USER and
# REGISTRY_PASSWORD.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
[ $# -ge 2 ] || { echo "usage: scripts/ci/image.sh <image> <commit sha> [git tag]" >&2; exit 2; }
image="$1"
commit="$2"
git_tag="${3:-}"
: "${REGISTRY_USER:?}" "${REGISTRY_PASSWORD:?}"
die() { echo "image.sh: $*" >&2; exit 1; }
[[ "${image%%/*}" == *[.:]* ]] || die "name the registry in the image, such as docker.io/you/draftmesh"

login() { printf '%s' "$REGISTRY_PASSWORD" | docker login "${image%%/*}" --username "$REGISTRY_USER" --password-stdin; }
if [ -n "$git_tag" ]; then
  [[ "$git_tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "$git_tag is not a vX.Y.Z tag"
  login
  docker buildx imagetools create -t "$image:${git_tag#v}" "$image:$commit" ||
    die "no $image:$commit to release; let the pipeline for that commit on main finish, then restart this one"
  exit 0
fi
# The Terraform configurations create x86-64 machines.
[ "$(uname -m)" = x86_64 ] || die "this agent is $(uname -m); build the image on an x86-64 agent"
docker build -t "$image:$commit" --build-arg DRAFTMESH_BUILD_COMMIT="$commit" .
login
docker push "$image:$commit"
