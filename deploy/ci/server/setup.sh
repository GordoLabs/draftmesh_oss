#!/usr/bin/env bash
# Starts the Woodpecker CI server on this machine. Runs as root, from the directory that holds
# docker-compose.yml and settings.env (main.tf writes them). Safe to run again.
set -euo pipefail
umask 077
cd "$(dirname "$0")"

log() { echo "draftmesh-ci: $*"; }
die() { log "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run as root"
# A pipeline can take over this machine, and would have every document with it.
if [ -e "${DM_SERVER_DIR:-/opt/draftmesh}" ]; then
  rm -f settings.env # the OAuth secret has no business here
  die "this machine runs DraftMesh; the CI server needs a machine of its own"
fi
[ "$(uname -m)" = x86_64 ] || die "this machine is $(uname -m); the servers run x86-64 images, so build them on x86-64"

if ! docker compose version >/dev/null 2>&1; then
  command -v curl >/dev/null 2>&1 || die "install curl, or Docker with the compose plugin, then run again"
  log "installing Docker"
  (umask 022 && curl -fsSL https://get.docker.com | sh)
fi
systemctl enable --now docker >/dev/null 2>&1 || true
docker info >/dev/null 2>&1 || die "Docker is installed but not running"

# What the server and its agent know each other by. Made once.
if [ ! -s agent.secret ]; then
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > agent.secret.new
  mv agent.secret.new agent.secret
fi
{ cat settings.env; echo "WOODPECKER_AGENT_SECRET='$(cat agent.secret)'"; } > .env.new
mv .env.new .env

docker compose pull -q
docker compose up -d --remove-orphans
log "started"
