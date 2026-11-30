#!/usr/bin/env bash
# Agent Player — start the local control room at http://127.0.0.1:7777
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -d .venv ]; then
  python3 -m venv .venv
  .venv/bin/pip install -q -r requirements.txt
fi
exec .venv/bin/uvicorn agent_player.app:app --host 127.0.0.1 --port "${PORT:-7777}" "$@"
