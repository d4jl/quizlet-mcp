#!/bin/sh
set -eu

# Chromium for sign-in needs a headed display. Xvfb provides a virtual one inside the container; in
# MCP Apps clients the open_login view streams screenshots over CDP, so no VNC server is needed.
DISPLAY="${DISPLAY:-:99}"
export DISPLAY
screen_number="${DISPLAY#:}"
screen_number="${screen_number%%.*}"
socket="/tmp/.X11-unix/X${screen_number}"

Xvfb "$DISPLAY" -screen 0 1440x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
xvfb_pid=$!
attempt=0
while [ ! -S "$socket" ]; do
  if ! kill -0 "$xvfb_pid" 2>/dev/null; then
    cat /tmp/xvfb.log >&2 || true
    exit 1
  fi
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 100 ]; then
    echo "Xvfb did not create $socket" >&2
    cat /tmp/xvfb.log >&2 || true
    exit 1
  fi
  sleep 0.1
done

exec node /app/bin/quizlet-mcp.js "$@"
