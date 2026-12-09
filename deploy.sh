#!/usr/bin/env bash
# Build, deploy the render backend to a (GPU) host over ssh, and install/refresh the PlugTray app.
#   BACKEND_HOST  ssh destination of the backend host            (required, e.g. user@gpu-host)
#   BACKEND_DIR   backend directory on that host, relative to ~  (default apps/plugtray-video-editor)
#   PLUGTRAY_URL  PlugTray base URL                              (default http://localhost:3780)
#   VIDEO_EDITOR_API_URL  backend URL as seen from the browser   (written to dist/config.json)
# Host-specific settings (.env, compose.override.yaml) in BACKEND_DIR are kept across deploys.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REMOTE="${BACKEND_HOST:?set BACKEND_HOST to the ssh destination of the backend host}"
RDIR="${BACKEND_DIR:-apps/plugtray-video-editor}"
PLUGTRAY_URL="${PLUGTRAY_URL:-http://localhost:3780}"
node "$HERE/tools/build.mjs"
ssh "$REMOTE" "mkdir -p ~/$RDIR/data && cd ~/$RDIR && rm -rf src public app skill Dockerfile compose.yaml compose.cpu.yaml package.json .dockerignore"
tar -C "$HERE/server" --exclude data --exclude node_modules --exclude compose.override.yaml --exclude .env -cf - . | ssh "$REMOTE" "tar -C ~/$RDIR -xf -"
ssh "$REMOTE" "cd ~/$RDIR && docker compose up -d --build --remove-orphans 2>&1 | tail -3"
if curl -fsS "$PLUGTRAY_URL/api/installed-apps" | grep -q '"id":"video-editor"'; then
  curl -fsS -X POST "$PLUGTRAY_URL/api/installed-apps/video-editor/reinstall" >/dev/null && echo "PlugTray app refreshed"
else
  curl -fsS -X POST "$PLUGTRAY_URL/api/installed-apps" -H 'Content-Type: application/json' -d "{\"path\":\"$HERE\"}" >/dev/null && echo "PlugTray app installed"
fi
