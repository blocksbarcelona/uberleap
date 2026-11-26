#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME_DIR="$APP_DIR/.runtime"
PID_FILE="$RUNTIME_DIR/server.pid"
LOG_FILE="$RUNTIME_DIR/server.log"

mkdir -p "$RUNTIME_DIR"

if [[ -f "$APP_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$APP_DIR/.env"
  set +a
fi

PORT="${PORT:-18770}"
HOST="${HOST:-127.0.0.1}"

if [[ -f "$PID_FILE" ]]; then
  EXISTING_PID="$(cat "$PID_FILE")"
  if kill -0 "$EXISTING_PID" 2>/dev/null; then
    if curl -fsS "http://${HOST}:${PORT}/health" >/dev/null 2>&1; then
      echo "uberleap-contact-api ya está en marcha (PID $EXISTING_PID, puerto $PORT)."
      exit 0
    fi
  fi
  rm -f "$PID_FILE"
fi

if ss -tln 2>/dev/null | grep -q ":${PORT} "; then
  echo "El puerto $PORT ya está ocupado por otro proceso." >&2
  exit 1
fi

cd "$APP_DIR"
nohup node server.mjs >> "$LOG_FILE" 2>&1 &
NEW_PID=$!
echo "$NEW_PID" > "$PID_FILE"

for _ in {1..20}; do
  if curl -fsS "http://${HOST}:${PORT}/health" >/dev/null 2>&1; then
    echo "uberleap-contact-api iniciado (PID $NEW_PID, http://${HOST}:${PORT})."
    exit 0
  fi
  sleep 0.15
done

echo "Error al arrancar uberleap-contact-api. Revisa $LOG_FILE" >&2
exit 1
