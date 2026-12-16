#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"
PORT="${AGY_WEBUI_PORT:-8765}"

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

echo "========================================================================"
echo " AGY WebUI - Antigravity CLI Local Workbench"
echo " URL : http://127.0.0.1:${PORT}/"
echo " CWD : $ROOT_DIR"
echo "========================================================================"
export PYTHONPATH="${ROOT_DIR}${PYTHONPATH:+:$PYTHONPATH}"
exec "$PY_CMD" "$ROOT_DIR/agy_webui/server.py" --cwd "$ROOT_DIR" --port "$PORT" "$@"
