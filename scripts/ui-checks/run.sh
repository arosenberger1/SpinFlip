#!/bin/sh
# Browser checks for the UI (sign-in, agents, teams, terminals, the inbox, the grouped agent sidebar, card clicks, the collapsible drawer, live status, terminal focus, themes, scheduled tasks, the layout pass, memory and context thresholds, the team modals, and the agent dialog), in headless Chrome with a throwaway profile.
#
#   scripts/ui-checks/run.sh [signin agents ...]     (default: all of them)
#
# Each check gets a fresh server (fake provider, temp SPINFLIP_HOME, private tmux
# socket, port SF_UI_PORT or 24555) that is torn down afterwards. Run `yarn build`
# first: the server serves the built UI. Screenshots and the server log go to
# SF_UI_OUT (default: a new temp directory, printed at the end).
set -u
DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$DIR/../.." && pwd)
PORT=${SF_UI_PORT:-24555}
OUT=${SF_UI_OUT:-$(mktemp -d "${TMPDIR:-/tmp}/sf-ui-out-XXXXXX")}
mkdir -p "$OUT"
[ -f "$ROOT/web/dist/index.html" ] || { echo "run yarn build first" >&2; exit 2; }
CHECKS=${*:-signin team-members agents terminal inbox sidebar cards drawer live focus theme schedules layout memory teams agentform}
FAILED=

for C in $CHECKS; do
  H=$(mktemp -d "${TMPDIR:-/tmp}/sf-ui-home-XXXXXX"); mkdir -p "$H/work"
  SOCK="sf-ui-$$"
  LOG="$OUT/$C-server.log"
  (cd "$ROOT" && SPINFLIP_HOME="$H" SPINFLIP_TMUX_SOCKET="$SOCK" SPINFLIP_ENABLE_FAKE_PROVIDER=1 PORT="$PORT" NODE_ENV=production \
    exec node --import tsx server/index.ts) >"$LOG" 2>&1 &
  PID=$!
  LOGIN=
  for _ in $(seq 1 80); do
    LOGIN=$(grep -o 'http://[^ ]*login?key=[^ ]*' "$LOG" 2>/dev/null | head -1)
    [ -n "$LOGIN" ] && break
    sleep 0.25
  done
  echo "== $C"
  if [ -z "$LOGIN" ]; then
    echo "server did not start; see $LOG" >&2
    RC=1
  else
    (cd "$DIR" && SPINFLIP_TMUX_SOCKET="$SOCK" node "check-$C.mjs" "$LOGIN" "$H/work" "$OUT/$C")
    RC=$?
  fi
  kill "$PID" 2>/dev/null; wait "$PID" 2>/dev/null
  tmux -L "$SOCK" kill-server 2>/dev/null
  rm -f "${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/$SOCK"
  rm -rf "$H"
  if [ "$RC" -eq 0 ]; then echo "PASS $C"; else echo "FAIL $C"; FAILED="$FAILED $C"; fi
done

echo "screenshots and logs: $OUT"
[ -z "$FAILED" ] || { echo "failed:$FAILED" >&2; exit 1; }
