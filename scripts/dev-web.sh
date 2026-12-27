#!/usr/bin/env bash
#
# Dev launcher for the DraftMesh web app against the self-hosted DraftMesh server.
#
# Starts apps/web/dev/dev-host.ts (the OSS server, as `draftmesh start` runs it, on 127.0.0.1:5230),
# waits for it to answer, then starts the Vite dev server on 127.0.0.1:5173. Vite proxies /v1 (and its
# WebSocket), /auth, /__draftmesh, /doc-frame, /mcp, /oauth and /.well-known to the server, so the browser
# talks to ONE origin and you get hot reload.
#
# By default the server runs in a fresh temp folder on a temporary store (temp:), with sign-in
# provider `none` (you are the local owner) and three seeded demo documents. Nothing is kept after
# you stop it. See apps/web/dev/dev-host.ts for the DM_DEV_* variables (DM_DEV_AUTH=builtin,
# DM_DEV_STORE, DM_DEV_DIR, DM_DEV_SEED=0, DM_DEV_HOST_PORT).
#
# Open http://127.0.0.1:5173/ (NOT localhost).
#
# Usage:   pnpm dev:web
# Stop with Ctrl-C; the server is closed and its temp folder deleted with it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT/apps/web"

HOST_ORIGIN="${DM_DEV_HOST_ORIGIN:-http://127.0.0.1:${DM_DEV_HOST_PORT:-5230}}"

# Any HTTP answer counts (under provider none /v1/auth/me is a 404); 000 means nothing answered.
host_answers() {
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' "$HOST_ORIGIN/v1/auth/me" 2>/dev/null || true)"
  [[ -n "$code" && "$code" != "000" ]]
}

# Refuse to start if something already answers on the host port: the readiness poll below would
# otherwise accept THAT process as our child and Vite would attach to another checkout's server.
if host_answers; then
  echo "[dev] ERROR: something already answers at $HOST_ORIGIN — stop it (lsof -nP -iTCP:${HOST_ORIGIN##*:} -sTCP:LISTEN) or set DM_DEV_HOST_PORT." >&2
  exit 1
fi

echo "[dev] starting the DraftMesh server…"
pnpm exec tsx dev/dev-host.ts &
HOST_PID=$!

cleanup() {
  echo "[dev] shutting down…"
  # SIGTERM lets dev-host.ts close the server and delete its temp folder.
  kill -TERM "$HOST_PID" 2>/dev/null || true
  wait "$HOST_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "[dev] waiting for ${HOST_ORIGIN}…"
for _ in $(seq 1 240); do
  if host_answers; then break; fi
  if ! kill -0 "$HOST_PID" 2>/dev/null; then
    echo "[dev] ERROR: the DraftMesh server exited — check its output above." >&2
    exit 1
  fi
  sleep 0.5
done
if ! host_answers; then
  echo "[dev] ERROR: the DraftMesh server did not answer within 2 minutes." >&2
  exit 1
fi

echo "[dev] server up — starting Vite. Open http://127.0.0.1:5173/"
DM_DEV_HOST_ORIGIN="$HOST_ORIGIN" pnpm exec vite
