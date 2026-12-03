#!/usr/bin/env bash
# Installer test, run as a normal user on a clean Ubuntu machine
# (CI: an ubuntu:24.04 container). Two phases:
#
#   scripts/ci/test-install.sh missing   before Node, yarn, tmux and the build tools are
#                                        installed: install.sh lists them and exits 1
#   scripts/ci/test-install.sh full      after they are: install.sh installs, builds and
#                                        links `spinflip`; a second run changes nothing;
#                                        the server starts, the login URL signs in and the
#                                        UI loads; --service without systemd explains why
#
# It installs into $HOME (~/.local/bin) and starts a server on a free port with a
# temporary SPINFLIP_HOME, so it never touches an existing SpinFlip.
set -euo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
phase=${1:-}
fail() {
  echo "FAIL: $*" >&2
  exit 1
}
pass() { echo "PASS: $*"; }

if [ "$phase" = missing ]; then
  set +e
  out=$(bash "$REPO/scripts/install.sh" 2>&1)
  rc=$?
  set -e
  printf '%s\n' "$out"
  [ "$rc" -eq 1 ] || fail "install.sh exited $rc with requirements missing (expected 1)"
  for want in 'Node.js 26 or later' 'yarn' 'tmux 3 or later' 'build tools for node-pty' 'deb.nodesource.com/setup_26.x' 'then run scripts/install.sh again'; do
    grep -qF -- "$want" <<<"$out" || fail "the missing-requirements message doesn't mention: $want"
  done
  pass 'without its requirements, install.sh lists each one with the command to install it, and exits 1'
  exit 0
fi

[ "$phase" = full ] || {
  echo "usage: $0 missing|full" >&2
  exit 2
}

link="$HOME/.local/bin/spinflip"

out=$(bash "$REPO/scripts/install.sh" 2>&1) || {
  printf '%s\n' "$out"
  fail 'install.sh failed'
}
printf '%s\n' "$out"
[ -f "$REPO/web/dist/index.html" ] || fail 'no web/dist/index.html after the install'
[ "$(readlink "$link")" = "$REPO/bin/spinflip.mjs" ] || fail "$link does not point at bin/spinflip.mjs"
grep -qF 'spinflip: linked' <<<"$out" || fail 'the first run did not report linking spinflip'
pass 'install.sh installed, built the UI and linked spinflip'

out=$(bash "$REPO/scripts/install.sh" 2>&1) || {
  printf '%s\n' "$out"
  fail 'the second install.sh run failed'
}
grep -qF 'spinflip: already linked' <<<"$out" || fail "the second run changed the link: $out"
pass 'a second run finds everything in place'

help=$(env -u SPINFLIP_TOKEN "$link" help) || fail 'spinflip help failed'
grep -qF 'Usage: spinflip' <<<"$help" || fail 'spinflip help printed no usage'
set +e
who=$(env -u SPINFLIP_TOKEN "$link" whoami 2>&1)
rc=$?
set -e
if [ "$rc" -ne 2 ] || ! grep -qF 'not inside a SpinFlip agent session' <<<"$who"; then
  fail "spinflip outside a session: exit $rc, $who"
fi
pass 'the linked spinflip command runs (help; refuses outside an agent session)'

# Start the server the way the README says, on a free port with a throwaway home.
data=$(mktemp -d)
port=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
log="$data/server.log"
(cd "$REPO" && SPINFLIP_HOME="$data" SPINFLIP_TMUX_SOCKET="sf-install-$$" PORT="$port" exec yarn -s start) >"$log" 2>&1 &
server=$!
cleanup() {
  kill "$server" 2>/dev/null || true
  wait "$server" 2>/dev/null || true
  tmux -L "sf-install-$$" kill-server 2>/dev/null || true
  rm -rf "$data"
}
trap cleanup EXIT

login=
for _ in $(seq 1 120); do
  login=$(grep -oE 'http://[^ ]+login\?key=[^ ]+' "$log" | head -1 || true)
  [ -n "$login" ] && break
  kill -0 "$server" 2>/dev/null || break
  sleep 0.25
done
[ -n "$login" ] || {
  cat "$log"
  fail 'the server did not print a login URL'
}
base="http://127.0.0.1:$port"

headers=$(curl -fsS -o /dev/null -D - "$login")
grep -qiE '^HTTP/[0-9.]+ 30[23]' <<<"$headers" || fail "the login URL did not redirect: $headers"
cookie=$(grep -i '^set-cookie:' <<<"$headers" | head -1 | sed -E 's/^[Ss]et-[Cc]ookie: *([^;]+).*/\1/' | tr -d '\r')
[ -n "$cookie" ] || fail 'the login URL set no cookie'
page=$(curl -fsS "$base/")
grep -qF '<div id="root">' <<<"$page" || fail 'the UI page did not load'
agents=$(curl -fsS -H "Cookie: $cookie" "$base/api/agents")
grep -qF '"agents"' <<<"$agents" || fail "GET /api/agents with the login cookie: $agents"
status=$(curl -s -o /dev/null -w '%{http_code}' "$base/api/agents")
[ "$status" = 401 ] || fail "GET /api/agents without the cookie returned $status (expected 401)"
pass "yarn start serves the UI on $base; the login URL signs in; the API needs the cookie"

set +e
out=$(bash "$REPO/scripts/install.sh" --service 2>&1)
rc=$?
set -e
if [ "$rc" -ne 1 ] || ! grep -qF 'systemd user services are not available here' <<<"$out"; then
  fail "--service without systemd: exit $rc, $out"
fi
grep -qF 'yarn start' <<<"$out" || fail '--service without systemd does not suggest yarn start'
pass '--service without systemd explains why and exits 1'

echo 'install test: all passed'
