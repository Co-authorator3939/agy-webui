#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"
PORT="${AGY_WEBUI_PORT:-8765}"
DO_RESTART=0
EXTRA_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --restart)
      DO_RESTART=1
      shift
      ;;
    --port)
      if [[ $# -ge 2 ]]; then
        PORT="$2"
        shift 2
      else
        EXTRA_ARGS+=("$1")
        shift
      fi
      ;;
    --port=*)
      PORT="${1#--port=}"
      shift
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "[ERROR] Invalid port: ${PORT} (must be integer 1-65535)"
  exit 1
fi

if command -v python3 >/dev/null 2>&1; then
  PY_CMD="python3"
elif command -v python >/dev/null 2>&1; then
  PY_CMD="python"
else
  echo "[ERROR] Python 3.10+ not found in PATH."
  exit 1
fi

if ! "$PY_CMD" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'; then
  echo "[ERROR] Python 3.10 or higher is required (found: $("$PY_CMD" --version 2>&1))."
  exit 1
fi

if [[ "$DO_RESTART" -eq 1 ]]; then
  echo "[INFO] --restart: checking for existing AGY WebUI on port ${PORT}..."
  PIDS=""
  if command -v lsof >/dev/null 2>&1; then
    PIDS="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true)"
  elif command -v ss >/dev/null 2>&1; then
    PIDS="$(ss -ltnp "sport = :$PORT" 2>/dev/null | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | sort -u || true)"
  fi
  for pid in $PIDS; do
    cmdline="$(ps -p "$pid" -o args= 2>/dev/null || true)"
    if [[ "$cmdline" == *agy_webui* && "$cmdline" == *server.py* ]]; then
      echo "[INFO] Stopping existing AGY WebUI (PID $pid)..."
      kill -TERM "$pid" 2>/dev/null || true
      for _ in $(seq 1 25); do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.2
      done
      if kill -0 "$pid" 2>/dev/null; then
        kill -KILL "$pid" 2>/dev/null || true
      fi
    else
      echo "[WARN] Port ${PORT} is used by non-AGY process (PID $pid); skipping."
    fi
  done
fi

echo "========================================================================"
echo " AGY WebUI - Antigravity CLI Local Workbench"
echo " URL : http://127.0.0.1:${PORT}/"
echo " CWD : $ROOT_DIR"
echo "========================================================================"
export PYTHONPATH="${ROOT_DIR}${PYTHONPATH:+:$PYTHONPATH}"
exec "$PY_CMD" "$ROOT_DIR/agy_webui/server.py" --cwd "$ROOT_DIR" --port "$PORT" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
