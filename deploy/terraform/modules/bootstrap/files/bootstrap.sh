#!/usr/bin/env bash
# Turns a fresh Linux machine into a DraftMesh team server. Runs as root, from the directory that
# holds docker-compose.yml, Caddyfile, .env, draftmesh.env and git-token (the Terraform bootstrap
# module writes them). Safe to run again: every step checks before it changes anything.
set -euo pipefail

cd "$(dirname "$0")"
set -a
# shellcheck disable=SC1091
. ./.env
set +a

log() { echo "draftmesh-bootstrap: $*"; }
die() { log "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run as root"

# 1. The data disk. A cloud attaches it after the machine starts, so wait for it. Format it only
#    when the probe says, with certainty, that it holds nothing: a disk that already carries a
#    filesystem is a previous server's documents.
if [ -n "${DM_DATA_DEVICE:-}" ]; then
  for _ in $(seq 1 120); do
    [ -b "$DM_DATA_DEVICE" ] && break
    sleep 5
  done
  [ -b "$DM_DATA_DEVICE" ] || die "the data disk $DM_DATA_DEVICE did not appear"
  probe=0
  blkid -p "$DM_DATA_DEVICE" >/dev/null 2>&1 || probe=$?
  case "$probe" in
    0) ;;
    2) log "formatting the empty data disk $DM_DATA_DEVICE"
       mkfs.ext4 -q -L draftmesh-data "$DM_DATA_DEVICE" ;;
    *) die "could not probe $DM_DATA_DEVICE (blkid exit $probe); not formatting it" ;;
  esac
  uuid="$(blkid -s UUID -o value "$DM_DATA_DEVICE")"
  [ -n "$uuid" ] || die "$DM_DATA_DEVICE has no filesystem UUID"
  mkdir -p "$DRAFTMESH_DATA_DIR"
  grep -q "UUID=$uuid " /etc/fstab || echo "UUID=$uuid $DRAFTMESH_DATA_DIR ext4 defaults,nofail 0 2" >> /etc/fstab
  mountpoint -q "$DRAFTMESH_DATA_DIR" || mount "$DRAFTMESH_DATA_DIR"
fi

# 2. Docker with the compose plugin, from Docker's own installer when the machine has none.
if ! docker compose version >/dev/null 2>&1; then
  command -v curl >/dev/null 2>&1 || die "install curl, or Docker with the compose plugin, then run again"
  log "installing Docker"
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker >/dev/null 2>&1 || true
docker info >/dev/null 2>&1 || die "Docker is installed but not running"

# 3. The folders the containers write to. The image runs as uid 1000 (node).
install -d -o 1000 -g 1000 "$DRAFTMESH_DATA_DIR/data"
install -d "$DRAFTMESH_DATA_DIR/caddy/data" "$DRAFTMESH_DATA_DIR/caddy/config"

# 4. The image: built from a git repository when one is named, pulled otherwise.
if [ -n "${DM_BUILD_FROM_GIT:-}" ]; then
  if ! command -v git >/dev/null 2>&1; then
    if command -v apt-get >/dev/null 2>&1; then
      apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y -q git
    else
      die "install git to build the image, then run again"
    fi
  fi
  log "building $DRAFTMESH_IMAGE from $DM_BUILD_FROM_GIT"
  build=(build -q -t "$DRAFTMESH_IMAGE")
  [ -z "${DM_BUILD_TARGET:-}" ] || build+=(--target "$DM_BUILD_TARGET")
  if [ -s git-token ]; then
    # Named after the host, so that BuildKit sends it nowhere else.
    host="${DM_BUILD_FROM_GIT#https://}"
    build+=(--secret "id=GIT_AUTH_TOKEN.${host%%/*},src=git-token")
  fi
  docker "${build[@]}" "$DM_BUILD_FROM_GIT"
elif ! docker compose pull -q draftmesh; then
  # An image you loaded or built on this machine yourself is fine; anything else is an error.
  docker image inspect "$DRAFTMESH_IMAGE" >/dev/null 2>&1 || die "could not pull $DRAFTMESH_IMAGE"
  log "could not pull $DRAFTMESH_IMAGE; using the copy already on this machine"
fi

# 5. Start, or apply a changed setting.
docker compose pull -q caddy
docker compose up -d --remove-orphans
log "started. The one-time setup link is in: docker compose --project-directory $PWD logs draftmesh"
