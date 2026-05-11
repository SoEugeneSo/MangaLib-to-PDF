#!/bin/bash
cd "$(dirname "$0")"
if command -v python3 >/dev/null 2>&1; then
  exec python3 run.py
fi
if command -v python >/dev/null 2>&1; then
  exec python run.py
fi
echo "Установите Python 3: https://www.python.org/downloads/" >&2
exit 1
