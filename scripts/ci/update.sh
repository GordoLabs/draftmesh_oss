#!/bin/sh
# Update one server from the branch it follows. The pipelines deploy/ci/pipeline.sh writes run this,
# one phase in each step, and it has to work on its own: in a repository that follows somebody else's
# branch it is the only script there.
#
#   scripts/ci/update.sh fetch|build|check|deploy
#
# Reads SOURCE (`self`, or the https URL of a public git repository), BRANCH, IMAGE (no tag) and, for
# deploy, CLOUD and ENVIRONMENT. The phases share the folder .update in the checkout.
set -eu
cd "$(dirname "$0")/../.."
die() { echo "update.sh: $*" >&2; exit 1; }
: "${SOURCE:?}" "${BRANCH:?}" "${IMAGE:?}"

# The code host's token, which a private repository hands to every step. Nothing here needs it. This keeps
# it from tools that would pick it up, not from code that looks for it: the step's first process has it too.
unset CI_NETRC_USERNAME CI_NETRC_PASSWORD CI_NETRC_MACHINE
[ "${CI:-}" != woodpecker ] || rm -f "${HOME:?}/.netrc"

if [ "$SOURCE" = self ]; then source_dir=.; else source_dir=.update/source; fi
commit() { cat .update/commit 2>/dev/null || die "no commit; the fetch step has to run first"; }

case "${1:-}" in
  fetch)
    rm -rf .update
    mkdir .update
    # Deploy can also be pressed on the pipeline of a pull request, a tag or another branch, whose code
    # or settings nobody has agreed to.
    if [ "$SOURCE" = self ]; then expected="$BRANCH"; else expected="${CI_REPO_DEFAULT_BRANCH:?}"; fi
    [ "${CI_COMMIT_REF:-}" = "refs/heads/$expected" ] ||
      die "this server is updated from the branch $expected, and this pipeline ran for ${CI_COMMIT_REF:-an unknown ref}"
    if [ "$SOURCE" = self ]; then
      echo "${CI_COMMIT_SHA:?}" > .update/commit
    else
      git init -q "$source_dir"
      GIT_TERMINAL_PROMPT=0 git -C "$source_dir" fetch -q --depth 1 -- "$SOURCE" "refs/heads/$BRANCH" ||
        die "cannot read the branch $BRANCH of $SOURCE"
      git -C "$source_dir" checkout -q --detach FETCH_HEAD
      git -C "$source_dir" rev-parse HEAD > .update/commit
    fi
    echo "$BRANCH is at $(commit)"
    # When the registry does not answer, the build finds out why.
    if docker manifest inspect "$IMAGE:$(commit)" >/dev/null 2>&1; then
      echo "its image is already in the registry"
      touch .update/built
    fi
    ;;
  build)
    image="$IMAGE:$(commit)"
    [ ! -e .update/built ] || { echo "$image exists; nothing to build"; exit 0; }
    exec "$source_dir/scripts/ci/run.sh" --docker scripts/ci/image.sh "$IMAGE" "${image##*:}"
    ;;
  check)
    image="$IMAGE:$(commit)"
    exec "$source_dir/scripts/ci/check-image.sh" "$image"
    ;;
  deploy)
    : "${CLOUD:?}" "${ENVIRONMENT:?}"
    image="$IMAGE:$(commit)"
    # The settings are this repository's, also when the code is not. All of them: env.sh compares them.
    [ "$SOURCE" = self ] || cp -R deploy/environments/. "$source_dir/deploy/environments/"
    # With an unchanged image and settings Terraform finds nothing to do, and the server keeps running.
    # build_from_git in the settings would win over the image.
    exec "$source_dir/deploy/terraform/env.sh" "$CLOUD" "$ENVIRONMENT" deploy -var "image=$image" -var build_from_git=
    ;;
  *) echo "usage: scripts/ci/update.sh fetch|build|check|deploy" >&2; exit 2 ;;
esac
