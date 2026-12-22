#!/bin/sh
# gitleaks over the commits a pull request adds, with the repository's .gitleaks.toml
# (.gitleaksignore at the root is read automatically).
#
#   scripts/ci/secret-scan.sh <target branch>
#
# Needs full history and origin/<target branch>; .woodpecker/security.yml's clone step fetches both.
# A fixture that looks like a credential trips it: mark its line `gitleaks:allow`, or add the
# finding's fingerprint to .gitleaksignore.
set -eu
target="${1:?usage: scripts/ci/secret-scan.sh <target branch>}"
cd "$(dirname "$0")/../.."
git config --global --add safe.directory "$PWD"
base="$(git merge-base "refs/remotes/origin/$target" HEAD)" || {
  echo "cannot find where this branch left origin/$target; refusing to report a clean scan" >&2
  exit 1
}
commits="$(git rev-list --count --no-merges "$base..HEAD")"
echo "scanning $commits commit(s) since $base"
exec gitleaks git --no-banner --redact --exit-code 1 --config .gitleaks.toml \
  --log-opts="--no-merges $base..HEAD" .
