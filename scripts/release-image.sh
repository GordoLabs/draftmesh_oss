#!/usr/bin/env bash
# The container image release, by hand, after the npm release of the same version. The image holds the
# package npm serves: this downloads that tarball and installs it with the Dockerfile's `runtime` stage,
# for x86-64 and arm64, so nothing is compiled a second time.
#
#   scripts/release-image.sh --rehearse <file.tgz>   build and test both images from a tarball you packed,
#                                                    with this checkout's Dockerfile, then stop. Reads no
#                                                    registry credential and pushes nothing.
#   scripts/release-image.sh <X.Y.Z>                 the release, run by the owner: the same from the
#                                                    tarball and the commit npm has for X.Y.Z, then, after a
#                                                    confirmation, push it as X.Y.Z, and as `latest` when
#                                                    npm's `latest` is X.Y.Z
#
# Before the first release: `docker login ghcr.io` with a GitHub token that may write packages. After it:
# GitHub makes a new package private, so make it public once. The script checks that anyone can pull
# the image and says where to change that. Running it again for the same version is safe.
# Agents run only the --rehearse form.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
IMAGE=ghcr.io/gordolabs/draftmesh_oss
PACKAGE_SETTINGS=https://github.com/users/GordoLabs/packages/container/draftmesh_oss/settings
ARCHS=(amd64 arm64)
fail() { echo "ERROR: $*" >&2; exit 1; }
usage() { fail 'Usage: release-image.sh <X.Y.Z> | --rehearse <file.tgz>'; }
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
# The build context the runtime stage's COPY --from=build reads, in place of the compiled stage.
mkdir -p "$WORK/package/out" "$WORK/empty" "$WORK/anonymous"

REHEARSE=0
if [[ $# == 2 && "$1" == --rehearse ]]; then
  REHEARSE=1
  [[ -f "$2" ]] || fail "$2 is not a file"
  cp "$2" "$WORK/package/out/"
elif [[ $# != 1 || ! "$1" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  usage
fi
docker info >/dev/null 2>&1 || fail 'Docker is not running'
docker buildx version >/dev/null 2>&1 || fail 'this needs the docker buildx plugin'

if [[ "$REHEARSE" == 1 ]]; then
  cp Dockerfile "$WORK/Dockerfile"
  COMMIT="$(git rev-parse HEAD)"
  TAG=draftmesh-rehearsal
else
  VERSION="$1"
  # The first open-source version is the floor: an older npm version is a different product.
  node --input-type=module - "$VERSION" <<'JS' || fail "draftmesh $VERSION is older than the first open-source release"
const { FIRST_OSS_VERSION } = await import(`${process.cwd()}/scripts/npm-release-plan.mjs`);
const [v, floor] = [process.argv[2], FIRST_OSS_VERSION].map((x) => x.split(".").map(Number));
const first = v.findIndex((n, i) => n !== floor[i]);
process.exit(first === -1 || v[first] > floor[first] ? 0 : 1);
JS
  COMMIT="$(npm view "draftmesh@$VERSION" gitHead)" || fail "npm does not serve draftmesh@$VERSION; publish it first with scripts/release-npm.sh"
  [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail "npm names no commit for draftmesh@$VERSION"
  git show "$COMMIT:Dockerfile" > "$WORK/Dockerfile" 2>/dev/null || fail "this checkout does not have $COMMIT, the commit npm's draftmesh@$VERSION was built from; run git fetch"
  npm pack "draftmesh@$VERSION" --pack-destination "$WORK/package/out" --silent >/dev/null
  TAG="$IMAGE:$VERSION"
fi
packed=("$WORK"/package/out/draftmesh-*.tgz)
[[ ${#packed[@]} == 1 && -f "${packed[0]}" ]] || fail 'expected one draftmesh-<version>.tgz'

# A Mac or an ARM machine runs the x86-64 image through emulation, and the reverse. Find out before building.
NODE_IMAGE="$(sed -n 's/^ARG NODE_IMAGE=//p' "$WORK/Dockerfile")"
[[ -n "$NODE_IMAGE" ]] || fail 'the Dockerfile names no NODE_IMAGE'
for arch in "${ARCHS[@]}"; do
  # A build, not `docker run`: Docker's classic image store holds a pinned digest for one platform only.
  printf 'FROM %s\nRUN node --version\n' "$NODE_IMAGE" |
    docker build --platform "linux/$arch" --no-cache --output type=cacheonly -f - "$WORK/empty" ||
    fail "Docker on this computer cannot run $arch images, so they cannot be built or tested here. On a Mac, change \"Use Rosetta for x86_64/amd64 emulation\" in Docker Desktop (Settings > General) and restart it; on Linux, install QEMU's binfmt support."
done

pnpm install --frozen-lockfile
for arch in "${ARCHS[@]}"; do
  # One architecture at a time, into this Docker: what the tests run is what gets pushed.
  docker build --platform "linux/$arch" --provenance=false --pull \
    --build-context "build=$WORK/package" --label "org.opencontainers.image.revision=$COMMIT" \
    -t "$TAG-$arch" -f "$WORK/Dockerfile" "$WORK/empty"
  built="$(docker image inspect "$TAG-$arch" --format '{{.Architecture}}')"
  [[ "$built" == "$arch" ]] || fail "$TAG-$arch is a $built image"
  # Without DM_TEST_REQUIRE_DOCKER the suite skips, and passes, when it cannot find Docker.
  DM_TEST_REQUIRE_DOCKER=1 DM_TEST_CONTAINER_IMAGE="$TAG-$arch" pnpm exec vitest run test/container/container.docker.test.ts ||
    fail "the $arch image failed its test; nothing was pushed"
done
if [[ "$REHEARSE" == 1 ]]; then
  echo "Rehearsal: $TAG-amd64 and $TAG-arm64 were built and passed. Nothing was pushed."
  exit 0
fi

LATEST="$(npm view draftmesh dist-tags.latest)" || fail "cannot read npm's latest version; nothing was pushed"
tags=(-t "$TAG")
if [[ "$LATEST" == "$VERSION" ]]; then
  tags+=(-t "$IMAGE:latest")
else
  echo "npm's latest is $LATEST, so $IMAGE:latest stays where it is."
fi
read -r -p "Push $TAG to the public registry? [y/N] " reply || reply=
[[ "$reply" == y || "$reply" == Y || "$reply" == yes ]] || { echo 'Nothing was pushed.'; exit 1; }
sources=()
for arch in "${ARCHS[@]}"; do
  docker push "$TAG-$arch" || fail "could not push $TAG-$arch; sign in with: docker login ghcr.io"
  sources+=("$TAG-$arch")
done
docker buildx imagetools create "${tags[@]}" "${sources[@]}"
# A server and a new user pull without signing in, so check with no credentials at all. The unrelated entry
# matters: with none, the CLI on a Mac asks the keychain and would find the owner's own login.
echo '{"auths":{"none.invalid":{"auth":"bm9uZTpub25l"}}}' > "$WORK/anonymous/config.json"
DOCKER_CONFIG="$WORK/anonymous" scripts/ci/check-image.sh "$TAG" ||
  fail "$TAG is pushed, but nobody can pull it yet. Make the package public under $PACKAGE_SETTINGS, then run this again."
echo "$TAG is published."
