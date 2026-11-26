#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PID_FILE="$APP_DIR/.runtime/server.pid"

if [[ ! -f "$PID_FILE" ]]; then
  echo "uberleap-contact-api no está en marcha (sin PID)."
  exit 0
fi

PID="$(cat "$PID_FILE")"
if kill -0 "$PID" 2>/dev/null; then
  kill "$PID"
  for _ in {1..20}; do
    if ! kill -0 "$PID" 2>/dev/null; then
      break
    fi
    sleep 0.1
  done
  if kill -0 "$PID" 2>/dev/null; then
    kill -9 "$PID"
  fi
  echo "uberleap-contact-api detenido (PID $PID)."
else
  echo "Proceso $PID ya no existía."
fi

rm -f "$PID_FILE"
