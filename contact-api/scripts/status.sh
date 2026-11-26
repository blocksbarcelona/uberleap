#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PID_FILE="$APP_DIR/.runtime/server.pid"

if [[ -f "$APP_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$APP_DIR/.env"
  set +a
fi

PORT="${PORT:-18770}"
HOST="${HOST:-127.0.0.1}"

if [[ -f "$PID_FILE" ]]; then
  PID="$(cat "$PID_FILE")"
  if kill -0 "$PID" 2>/dev/null; then
    echo "Running (PID $PID)"
    curl -fsS "http://${HOST}:${PORT}/health" && echo ""
    exit 0
  fi
fi

echo "Stopped"
exit 1
