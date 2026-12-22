#!/usr/bin/env bash
# Run one CI command inside a Debian-based node image, the way every .woodpecker/ step does:
#
#   scripts/ci/run.sh [--docker] <command> [args...]
#
# A CI step starts as root in a fresh container that shares only the checkout with the other steps.
# This installs the pnpm version package.json pins, hands the checkout to the image's `node` user and
# runs the command as that user, so tests that depend on file permissions behave as on a laptop.
#
# --docker also starts a Docker daemon INSIDE the step (the step needs `privileged: true`). The
# daemon, the containers it starts and the tests then share one network and one filesystem, so
# published ports are on 127.0.0.1 and bind mounts resolve. The agent host's Docker socket is never
# mounted. Without --docker the command must not be able to reach a daemon, and this checks it.
#
# Run as a normal user (on your own machine) it runs the command unchanged.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

with_docker=0
if [ "${1:-}" = --docker ]; then with_docker=1; shift; fi
[ $# -gt 0 ] || { echo "usage: scripts/ci/run.sh [--docker] <command> [args...]" >&2; exit 2; }
[ "$(id -u)" = 0 ] || exec "$@"

die() { echo "ci: $*" >&2; exit 1; }

if [ "$with_docker" = 1 ]; then
  if ! command -v dockerd >/dev/null 2>&1; then
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      docker.io docker-cli docker-buildx docker-compose iptables ca-certificates >/dev/null
  fi
  # overlayfs cannot stack on the container's own overlay root. The workspace is a real volume, so
  # the daemon keeps its images there, beside (not inside) the checkout; it is deleted with it.
  data_root="${CI_DOCKER_DATA_ROOT:-${CI_WORKSPACE:+/woodpecker/.docker-data}}"
  dockerd --group node --data-root "${data_root:-/var/lib/docker}" >/tmp/dockerd.log 2>&1 &
  for _ in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 1; done
  docker info >/dev/null 2>&1 || { tail -n 30 /tmp/dockerd.log >&2; die "the Docker daemon did not start (is the step privileged?)"; }
  # testcontainers sees it is inside a container and would address the bridge gateway instead.
  export TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1
  # A Docker suite that would skip itself fails instead (test/helpers/docker.ts).
  export DM_TEST_REQUIRE_DOCKER=1
else
  [ ! -e /var/run/docker.sock ] || die "a Docker socket is mounted; this step must run without Docker"
  [ -z "${DOCKER_HOST:-}" ] || die "DOCKER_HOST is set; this step must run without Docker"
fi

pnpm_version="$(node -p 'require("./package.json").packageManager.split("@")[1]')"
[ "$(pnpm --version 2>/dev/null || true)" = "$pnpm_version" ] || npm install -g --silent --ignore-scripts "pnpm@$pnpm_version"

# On a private repository Woodpecker puts the code host's token in every step. Nothing run from here
# needs it, so tests and dependencies do not get to see it.
unset CI_NETRC_USERNAME CI_NETRC_PASSWORD CI_NETRC_MACHINE

chown -R node:node .
export HOME=/home/node npm_config_store_dir=/home/node/.pnpm-store
status=0
setpriv --reuid=node --regid=node --init-groups "$@" || status=$?
exit "$status"
