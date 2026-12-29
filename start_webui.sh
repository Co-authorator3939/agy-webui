#!/bin/sh
set -eu
cd "$(dirname "$0")"
check_python() {
    "$1" -B -c 'import sys; sys.exit(sys.version_info < (3, 10))' >/dev/null 2>&1
}
if [ -n "${AGY_PYTHON:-}" ]; then
    if check_python "$AGY_PYTHON"; then exec "$AGY_PYTHON" -B -X utf8 app/server.py "$@"; fi
else
    for python in python3 python; do
        if check_python "$python"; then exec "$python" -B -X utf8 app/server.py "$@"; fi
    done
fi
echo 'Please install Python 3.10+ or set AGY_PYTHON to a compatible executable. https://www.python.org/downloads/' >&2
exit 1
