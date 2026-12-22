#!/usr/bin/env bash
# Build the npm package at this commit, pack it and smoke-test the tarball. Publishes nothing.
#
#   scripts/ci/package.sh <commit sha> <pipeline number>
#
# The smoke's dev channel wants X.Y.Z-dev.N.g<sha7>, so a stable manifest version is rewritten first.
# That dirties the checkout: run it in CI, not in a tree you are working in.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
[ $# = 2 ] || { echo "usage: scripts/ci/package.sh <commit sha> <pipeline number>" >&2; exit 2; }
commit="$1"
number="$2"

current="$(node -p "require('./apps/daemon/package.json').version")"
if printf '%s' "$current" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
  dev="$(node --input-type=module -e "import { devVersion } from './scripts/npm-release-plan.mjs'; console.log(devVersion(process.argv[1], Number(process.argv[2]), process.argv[3]));" "$current" "$number" "$commit")"
  node scripts/npm-release-plan.mjs set-version "$dev"
fi

# The version rewrite dirties the tree; name the commit so the package's gitHead matches.
DRAFTMESH_BUILD_COMMIT="$commit" pnpm build:package

packs="$(mktemp -d)"
trap 'rm -rf "$packs"' EXIT
npm pack apps/daemon/dist --pack-destination "$packs"
version="$(node -p "require('./apps/daemon/dist/package.json').version")"
node scripts/npm-package-smoke.mjs --channel dev \
  --version "$version" \
  --commit "$commit" \
  --tgz "$packs/draftmesh-$version.tgz" \
  --with-optional
