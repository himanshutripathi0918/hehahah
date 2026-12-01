#!/usr/bin/env bash
# One-command launch for macOS / Linux: creates .venv on first run, then starts VoltTwin.
set -euo pipefail
cd "$(dirname "$0")"
PY="${PYTHON:-python3}"
if [ ! -d .venv ]; then
  echo "First run: creating .venv and installing dependencies (needs internet once)..."
  "$PY" -m venv .venv
  ./.venv/bin/python -m pip install --upgrade pip >/dev/null
  ./.venv/bin/python -m pip install -r requirements.txt
fi
exec ./.venv/bin/python launch.py "$@"
