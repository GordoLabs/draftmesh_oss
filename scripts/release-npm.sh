#!/usr/bin/env bash
# The draftmesh npm release, by hand. One package, `draftmesh` (the self-hosted
# server, CLI and web app), versioned by apps/daemon/package.json and built by
# `pnpm build:package`.
#
#   scripts/release-npm.sh <X.Y.Z>                   open the bump PR (the owner merges it; merging
#                                                    publishes nothing)
#   scripts/release-npm.sh --publish --dry-run       build, pack and smoke merged main exactly as a publish
#                                                    would, then stop: no npm login, no publish (the default
#                                                    way to rehearse a release, and what the tests run)
#   scripts/release-npm.sh --publish                 the release, run by the owner after the merge: the
#                                                    same, then `npm publish --tag latest` after a
#                                                    confirmation
#
# A publish runs only from the primary checkout (not a git worktree, not
# .claude/worktrees/), clean, on main, at origin/main; every GIT_* variable is
# cleared first so none can point git at another checkout.
# The tarball that publishes is the one packed ONCE and smoke-tested: its
# sha256 is checked again right before `npm publish <file.tgz>`.
# Nothing below FIRST_OSS_VERSION (1.0.0) is published.
# A resume from the same commit publishes nothing: a version npm already holds
# from this commit is skipped, one from another commit is refused.
# The bump PR opens against REPO_SLUG (scripts/npm-release-plan.mjs).
#
# Runbook:
#   1. Run the bump form; the owner reviews and merges the PR. Merging publishes
#      nothing: no CI job publishes, and no npm token is stored anywhere.
#   2. In the primary checkout, on updated main, rehearse with
#      `--publish --dry-run`.
#   3. The owner runs `--publish` and answers the npm login and OTP prompts.
#   4. Run what the script prints under "Next, by hand": the vX.Y.Z tag and its push, and the
#      smoke against the registry (npm can take minutes to serve a version), then the container image
#      of the same version (scripts/release-image.sh).
# On npm, enable two-factor authentication on the publishing account, and set
# the package's publishing access to "Require two-factor authentication and
# disallow tokens". Leave trusted publishing unconfigured: nothing here uses it.
# Agents run only the bump and the --dry-run forms; the owner merges the bump
# PR and runs everything that publishes.
set -euo pipefail
# Nothing in the environment may steer git to another checkout (GIT_DIR,
# GIT_COMMON_DIR, GIT_WORK_TREE...): the guards below read this one.
while IFS= read -r git_var; do unset "$git_var"; done < <(compgen -e | grep '^GIT_' || true)
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
DAEMON_PKG=apps/daemon/package.json
CHANGELOG=apps/daemon/publish/CHANGELOG.md
FIRST_OSS_VERSION=1.0.0
CHANGELOG_APPENDED=0
RELEASE_BRANCH=""
PR_OPENED=0
BODY_FILE=""
PACK_DIR=""
fail() { echo "ERROR: $*" >&2; exit 1; }
confirm() {
  local reply
  read -r -p "$1 [y/N] " reply || return 1
  [[ "$reply" == y || "$reply" == Y || "$reply" == yes || "$reply" == YES ]]
}
cleanup() {
  local status=$?
  [[ -z "$BODY_FILE" ]] || rm -f "$BODY_FILE"
  [[ -z "$PACK_DIR" ]] || rm -rf "$PACK_DIR"
  if [[ -n "$RELEASE_BRANCH" && "$PR_OPENED" != 1 ]]; then
    echo "NOTE: $RELEASE_BRANCH remains locally; no packages were published. Inspect git status before retrying." >&2
  fi
  return "$status"
}
trap cleanup EXIT
# #1088: what a user checks an install against. Read back from the registry,
# so it describes the tarball npm actually serves; paste the line into the
# GitHub release and the changelog entry.
print_integrity() {
  local version="$1" tmp tgz integrity served
  tmp="$(mktemp -d)"
  integrity="$(npm view "draftmesh@$version" dist.integrity)"
  tgz="$(cd "$tmp" && npm pack "draftmesh@$version" --silent)"
  served="$(sha256_of "$tmp/$tgz")"
  echo "draftmesh@$version sha256 $served integrity $integrity"
  if [[ -n "${TGZ_SHA:-}" && "$served" != "$TGZ_SHA" ]]; then
    echo "NOTE: npm serves sha256 $served, not the smoke-tested $TGZ_SHA (a resume of an earlier publish, or a different tarball)." >&2
  fi
  rm -rf "$tmp"
}
usage() { fail 'Usage: release-npm.sh <X.Y.Z> | --publish [--dry-run]'; }
sha256_of() {
  node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$1"
}
# The checkout a publish runs from: clean, on main, at
# origin/main, and the primary checkout (its .git a real directory).
require_release_checkout() {
  [[ -z "$(git status --porcelain)" ]] || fail 'working tree is dirty; commit or stash before releasing'
  [[ "$(git symbolic-ref --quiet --short HEAD)" == main ]] || fail 'release must start on main'
  [[ "$REPO_ROOT" != */.claude/worktrees/* ]] || fail 'refusing to build/publish from a .claude/worktrees/ checkout; use the primary checkout'
  [[ -d "$REPO_ROOT/.git" && ! -L "$REPO_ROOT/.git" ]] || fail 'refusing to build/publish from a worktree: .git is not a directory; use the primary checkout'
  local git_dir common_dir
  git_dir="$(git rev-parse --absolute-git-dir)"
  common_dir="$(cd "$(git rev-parse --git-common-dir)" && pwd -P)"
  [[ "$git_dir" == "$common_dir" ]] || fail 'refusing to build/publish from a worktree; use the primary checkout'
  git fetch origin main --quiet
  [[ "$(git rev-parse HEAD)" == "$(git rev-parse refs/remotes/origin/main)" ]] || fail 'HEAD must equal origin/main; synchronize main first'
}

MODE=bump
DRY_RUN=0
case "${1:-}" in
  --publish) MODE=publish ;;
  "" | --*) usage ;;
esac
if [[ "$MODE" == bump ]]; then
  [[ $# == 1 ]] || usage
else
  [[ $# == 1 || ( $# == 2 && "$2" == --dry-run ) ]] || usage
  [[ $# == 1 ]] || DRY_RUN=1
fi

# Validate versions without interpolating user input into JavaScript.
NEW_VERSION="$(node - "$MODE" "${1}" "$DAEMON_PKG" <<'JS'
const fs = require('fs');
const [mode, requested, path] = process.argv.slice(2);
const current = JSON.parse(fs.readFileSync(path, 'utf8')).version;
const stable = v => typeof v === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v);
function die(message) { console.error(`ERROR: ${message}`); process.exit(1); }
if (!stable(current)) die('the draftmesh workspace version must be a stable X.Y.Z');
const target = mode === 'publish' ? current : requested;
if (!stable(target)) die('version must be stable X.Y.Z (no prerelease or leading zeroes)');
if (mode === 'bump') {
  const a = target.split('.').map(BigInt), b = current.split('.').map(BigInt);
  const first = a.findIndex((v, i) => v !== b[i]);
  if (first === -1 || a[first] < b[first]) die('new version must increase the current version');
}
console.log(target);
JS
)"
if [[ "$MODE" == publish ]]; then
  require_release_checkout
else
  [[ -z "$(git status --porcelain)" ]] || fail 'working tree is dirty; commit or stash before releasing'
  [[ "$(git symbolic-ref --quiet --short HEAD)" == main ]] || fail 'release must start on main'
  git fetch origin main --quiet
  [[ "$(git rev-parse HEAD)" == "$(git rev-parse refs/remotes/origin/main)" ]] || fail 'HEAD must equal origin/main; synchronize main first'
fi
if [[ "$MODE" == publish ]]; then
  HEAD_SHA="$(git rev-parse HEAD)"
  # The freeze (no 0.x release): a real publish refuses below 1.0.0. A dry
  # run goes on, so the rehearsal still shows what would fail.
  BELOW_FLOOR=0
  node - "$NEW_VERSION" "$FIRST_OSS_VERSION" <<'JS' || BELOW_FLOOR=1
const [v, floor] = process.argv.slice(2).map((x) => x.split(".").map(Number));
const first = v.findIndex((n, i) => n !== floor[i]);
process.exit(first === -1 || v[first] > floor[first] ? 0 : 1);
JS
  if [[ "$BELOW_FLOOR" == 1 && "$DRY_RUN" != 1 ]]; then
    fail "draftmesh $NEW_VERSION is below $FIRST_OSS_VERSION; publishing is frozen until the $FIRST_OSS_VERSION release PR"
  fi
  # A failed registry lookup is not proof of absence. Only E404 permits publish.
  ALREADY_PUBLISHED=0
  if result="$(npm view "draftmesh@$NEW_VERSION" gitHead --json 2>/dev/null)"; then
    published_sha="$(printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try {const v=JSON.parse(s);if(typeof v!=="string")process.exit(1);console.log(v)} catch {process.exit(1)}})')"
    [[ "$published_sha" == "$HEAD_SHA" ]] || fail "draftmesh@$NEW_VERSION exists from a different commit; bump instead"
    ALREADY_PUBLISHED=1
  elif ! printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try {process.exit(JSON.parse(s).error.code === "E404" ? 0 : 1)} catch {process.exit(1)}})'; then
    fail "cannot establish registry absence for draftmesh@$NEW_VERSION; check npm connectivity and authentication"
  fi
  if [[ "$DRY_RUN" != 1 ]]; then
    confirm "Build merged main $NEW_VERSION for manual latest publication?" || exit 1
  fi
  pnpm install --frozen-lockfile
  # The package carries the web bundle too: build:package builds both.
  DRAFTMESH_BUILD_COMMIT="$HEAD_SHA" pnpm build:package
  node - "$NEW_VERSION" <<'JS'
const fs = require('fs');
const [version] = process.argv.slice(2);
if (JSON.parse(fs.readFileSync('apps/daemon/dist/package.json', 'utf8')).version !== version) throw Error('built package version mismatch');
JS
  [[ -z "$(git status --porcelain)" ]] || fail 'build changed tracked or unignored files; refusing publication'
  # Pack ONCE. This file is what the smoke checks and what publishes: the
  # tarball a new user would install, held to the smoke's allow-list and
  # exercised offline (scripts/npm-package-smoke.mjs).
  PACK_DIR="$(mktemp -d)"
  npm pack apps/daemon/dist --pack-destination "$PACK_DIR" --silent >/dev/null
  TGZ="$PACK_DIR/draftmesh-$NEW_VERSION.tgz"
  [[ -f "$TGZ" ]] || fail "npm pack did not produce draftmesh-$NEW_VERSION.tgz"
  TGZ_SHA="$(sha256_of "$TGZ")"
  node scripts/npm-package-smoke.mjs --version "$NEW_VERSION" --commit "$HEAD_SHA" --channel latest --tgz "$TGZ" || fail 'the pre-publish smoke failed; nothing was published'
  [[ "$(sha256_of "$TGZ")" == "$TGZ_SHA" ]] || fail 'the tarball changed during the smoke; nothing was published'
  echo "draftmesh-$NEW_VERSION.tgz sha256 $TGZ_SHA (smoke-tested)"
  if [[ "$DRY_RUN" == 1 ]]; then
    if [[ "$BELOW_FLOOR" == 1 ]]; then
      echo "Dry run: draftmesh $NEW_VERSION is below $FIRST_OSS_VERSION; a real publish would refuse."
    elif [[ "$ALREADY_PUBLISHED" == 1 ]]; then
      echo "Dry run: draftmesh@$NEW_VERSION is already on npm from $HEAD_SHA; a publish would skip it."
    else
      echo "Dry run: draftmesh@$NEW_VERSION built, packed and smoke-tested from $HEAD_SHA; a publish would run: npm publish <that tarball> --tag latest"
    fi
    exit 0
  fi
  if ! npm whoami >/dev/null 2>&1; then npm login; fi
  npm whoami
  echo 'Be available for npm OTP.'
  if [[ "$ALREADY_PUBLISHED" != 1 ]]; then
    confirm "Publish draftmesh@$NEW_VERSION to latest?" || exit 1
    # The bytes that publish are the bytes the smoke passed.
    [[ "$(sha256_of "$TGZ")" == "$TGZ_SHA" ]] || fail 'the tarball changed after the smoke; nothing was published'
    npm publish "$TGZ" --tag latest
  else
    echo "draftmesh@$NEW_VERSION is already published from $HEAD_SHA; skipping"
  fi
  # Printed, never run: the tag names the commit npm's version was built from.
  # Before the integrity read-back, which fails while npm is not yet serving a
  # version it just accepted.
  echo "Next, by hand:"
  echo "  git tag -a v$NEW_VERSION $HEAD_SHA -m \"draftmesh $NEW_VERSION\""
  echo "  git push origin v$NEW_VERSION"
  echo "  node scripts/npm-package-smoke.mjs --version $NEW_VERSION --commit $HEAD_SHA --registry"
  echo "  scripts/release-image.sh $NEW_VERSION"
  print_integrity "$NEW_VERSION"
  exit 0
fi
command -v gh >/dev/null || fail 'gh is required to open the bump PR'
gh auth status >/dev/null 2>&1 || fail 'gh is not authenticated'
# The repository the bump PR opens against: the plan module's REPO_SLUG.
# (Imported by path through the environment: a path in argv[1] would trip the
# module's own run-as-script check.)
REPO_SLUG="$(PLAN_MODULE="$REPO_ROOT/scripts/npm-release-plan.mjs" node --input-type=module -e 'import { pathToFileURL } from "node:url"; const m = await import(pathToFileURL(process.env.PLAN_MODULE).href); process.stdout.write(m.REPO_SLUG)')"
[[ "$REPO_SLUG" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail 'cannot read REPO_SLUG from scripts/npm-release-plan.mjs'
branch="release/v$NEW_VERSION"
if git show-ref --verify --quiet "refs/heads/$branch"; then fail "local branch $branch exists"; fi
remote_branches="$(git ls-remote --heads origin "refs/heads/$branch")"
[[ -z "$remote_branches" ]] || fail "remote branch $branch exists"
git switch -c "$branch"
RELEASE_BRANCH="$branch"
node - "$NEW_VERSION" "$DAEMON_PKG" <<'JS'
const fs = require('fs');
const [version, path] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(path, 'utf8'));
pkg.version = version;
fs.writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n');
JS
# Optional: fold a changelog line into the same commit so the PR is the whole
# release record. The changelog is not in the package's `files`, so it never ships.
if confirm "Append a changelog line to $CHANGELOG for $NEW_VERSION?"; then
  read -r -p "One-line note for the changelog (optional): " changelog_note
  if CHANGELOG_DATE="$(date +%Y-%m-%d)" \
     CHANGELOG_VERSION="$NEW_VERSION" \
     CHANGELOG_NOTE="$changelog_note" \
     node -e '
       const fs = require("fs");
       const p = process.argv[1];
       const header = "# draftmesh release changelog\n\nThe self-hosted server, CLI and web app, from 1.0.0.\n\n";
       const body = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : header;
       const note = (process.env.CHANGELOG_NOTE || "").trim();
       let bullet = "- **" + process.env.CHANGELOG_DATE + "** — `draftmesh@" + process.env.CHANGELOG_VERSION + "`.";
       if (note) bullet += " " + note;
       fs.writeFileSync(p, body.replace(/\n*$/, "\n") + bullet + "\n");
     ' "$CHANGELOG"; then
    CHANGELOG_APPENDED=1
  else
    echo "Changelog append failed; continuing without it."
  fi
fi
git add "$DAEMON_PKG"
if [[ "$CHANGELOG_APPENDED" == 1 ]]; then git add "$CHANGELOG"; fi
git commit -m "Bump draftmesh to $NEW_VERSION"
git push -u origin "$RELEASE_BRANCH"
BODY_FILE="$(mktemp)"
cat > "$BODY_FILE" <<EOF_BODY
Version bump to $NEW_VERSION. No build or npm operation was performed.

**Merging this does not publish.** After the merge, the owner publishes draftmesh@$NEW_VERSION (the self-hosted server, CLI and web app) to \`latest\` by running \`scripts/release-npm.sh --publish\` from the primary checkout, on updated main. \`scripts/release-npm.sh --publish --dry-run\` rehearses it without publishing.

**Human merge hold:** the owner must merge this release PR after reviewing it. Agents must not merge it.
EOF_BODY
PR_URL="$(gh pr create -R "$REPO_SLUG" --base main --head "$RELEASE_BRANCH" \
  --title "Bump draftmesh to $NEW_VERSION" --body-file "$BODY_FILE")"
PR_OPENED=1
echo "$PR_URL"
gh pr comment "$PR_URL" -R "$REPO_SLUG" --body "Human merge hold: handing this release PR to the owner to merge after reviewing it. Merging does not publish. Agents must not merge it."
echo 'Bump PR opened. Leave the merge to the owner; merging does not publish. After the merge, the owner runs scripts/release-npm.sh --publish from the primary checkout.'
