#!/usr/bin/env bash
# Install SpinFlip from this checkout. Safe to run again: a second
# run finds everything in place and changes nothing.
#
#   scripts/install.sh                   check requirements, yarn install, yarn build,
#                                        link `spinflip` into ~/.local/bin
#   scripts/install.sh --service         all of that, then install and start the
#                                        systemd user service (spinflip.service)
#   scripts/install.sh --remove-service  stop, disable and remove the service
#
# It never runs sudo. When something is missing it prints the command to run.
set -euo pipefail

usage() {
  sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'
}

mode=install
for arg in "$@"; do
  case "$arg" in
    -h | --help) usage; exit 0 ;;
    --service) mode=service ;;
    --remove-service) mode=remove-service ;;
    *) echo "install.sh: unknown option $arg" >&2; usage >&2; exit 2 ;;
  esac
done

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
BIN_DIR="$HOME/.local/bin"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT="$UNIT_DIR/spinflip.service"

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
have() { command -v "$1" >/dev/null 2>&1; }

is_wsl() { grep -qi microsoft /proc/version 2>/dev/null; }

# systemctl --user works only when systemd runs as PID 1 and a user manager is up.
need_user_systemd() {
  if have systemctl && systemctl --user show-environment >/dev/null 2>&1; then
    return 0
  fi
  echo "systemd user services are not available here." >&2
  if is_wsl; then
    cat >&2 <<'MSG'
On WSL, turn systemd on: add these lines to /etc/wsl.conf (sudo needed),
  [boot]
  systemd=true
then run `wsl --shutdown` in Windows PowerShell, reopen WSL and run this again.
MSG
  fi
  echo "Without the service, run SpinFlip in a terminal instead: cd $REPO && yarn start" >&2
  exit 1
}

if [ "$mode" = remove-service ]; then
  need_user_systemd
  if [ -f "$UNIT" ]; then
    systemctl --user disable --now spinflip.service >/dev/null 2>&1 || true
    rm -f "$UNIT"
    systemctl --user daemon-reload
    say "Removed and stopped spinflip.service. Agents' tmux sessions (if any) are still running."
  else
    say "spinflip.service is not installed; nothing to do."
  fi
  exit 0
fi

[ "$mode" = service ] && need_user_systemd

# --- 1. Requirements -------------------------------------------------------
missing=()
fixes=()

if [ "$(uname -s)" != "Linux" ]; then
  echo "SpinFlip runs on Linux (WSL2 on Windows). This is $(uname -s)." >&2
  exit 1
fi
if grep -qi microsoft /proc/version 2>/dev/null; then
  # shellcheck source=/dev/null
  say "OS: WSL ($(. /etc/os-release 2>/dev/null && echo "${PRETTY_NAME:-Linux}"))"
else
  warn "this is Linux but not WSL; SpinFlip is built for WSL2 and should work, but it is less tested here"
fi

if have node; then
  # Node 26 (the current LTS) or later.
  node_major=$(node -p 'process.versions.node.split(".")[0]')
  if [ "$node_major" -lt 26 ]; then
    missing+=("Node.js 26 or later (found $(node -v))")
    fixes+=("curl -fsSL https://deb.nodesource.com/setup_26.x | sudo -E bash - && sudo apt install -y nodejs")
  fi
else
  missing+=("Node.js 26 or later")
  fixes+=("curl -fsSL https://deb.nodesource.com/setup_26.x | sudo -E bash - && sudo apt install -y nodejs")
fi

if ! have yarn; then
  missing+=("yarn")
  fixes+=("sudo npm install -g yarn")
fi

if have tmux; then
  tmux_major=$(tmux -V | sed -E 's/^tmux (next-)?([0-9]+).*/\2/')
  if ! [ "$tmux_major" -ge 3 ] 2>/dev/null; then
    missing+=("tmux 3 or later (found $(tmux -V))")
    fixes+=("sudo apt update && sudo apt install -y tmux")
  fi
else
  missing+=("tmux 3 or later")
  fixes+=("sudo apt update && sudo apt install -y tmux")
fi

build_tools_missing=()
for tool in make g++ python3; do
  have "$tool" || build_tools_missing+=("$tool")
done
if [ "${#build_tools_missing[@]}" -gt 0 ]; then
  missing+=("build tools for node-pty (${build_tools_missing[*]})")
  fixes+=("sudo apt update && sudo apt install -y build-essential python3")
fi

if [ "${#missing[@]}" -gt 0 ]; then
  echo "Missing:" >&2
  for m in "${missing[@]}"; do echo "  - $m" >&2; done
  echo "Install them with:" >&2
  printf '%s\n' "${fixes[@]}" | awk '!seen[$0]++' | sed 's/^/  /' >&2
  echo "then run scripts/install.sh again." >&2
  exit 1
fi
say "Node $(node -v), yarn $(yarn -v), $(tmux -V), build tools: ok"

case "$REPO" in
  /mnt/*)
    warn "this checkout is under /mnt/ (the Windows filesystem). Keep SpinFlip and the repos your agents"
    warn "work in on the WSL filesystem (e.g. ~/source); /mnt/ is slow and file watching is unreliable."
    ;;
esac

# --- 2. Dependencies and build ---------------------------------------------
cd "$REPO"
say "Installing dependencies..."
yarn install --frozen-lockfile --silent
say "Building the web UI..."
build_log=$(mktemp)
if ! yarn -s build >"$build_log" 2>&1; then
  cat "$build_log" >&2
  rm -f "$build_log"
  echo "yarn build failed (output above)." >&2
  exit 1
fi
rm -f "$build_log"
say "Build: ok (web/dist)"

# --- 3. The spinflip command -----------------------------------------------
target="$REPO/bin/spinflip.mjs"
link="$BIN_DIR/spinflip"
mkdir -p "$BIN_DIR"
if [ -L "$link" ] && [ "$(readlink "$link")" = "$target" ]; then
  say "spinflip: already linked ($link)"
elif [ -L "$link" ]; then
  old=$(readlink "$link")
  ln -sfn "$target" "$link"
  say "spinflip: relinked $link -> $target (was $old)"
elif [ -e "$link" ]; then
  warn "$link exists and is not a symlink; left it alone. Remove it and run this again to link spinflip."
else
  ln -s "$target" "$link"
  say "spinflip: linked $link -> $target"
fi
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "$BIN_DIR is not on your PATH. Add this to ~/.bashrc: export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
esac

# --- 4. Provider CLIs --------------------------------------------------------
say "Provider CLIs:"
for cli in claude codex cursor-agent; do
  if have "$cli"; then
    say "  $cli: $(command -v "$cli")"
  else
    say "  $cli: not found (agents using it can't wake until it is installed and on PATH)"
  fi
done

# --- 5. Optional: the systemd user service ---------------------------------
if [ "$mode" = service ]; then
  need_user_systemd
  # Values to escape for a systemd unit: % is a specifier, and the PATH line is quoted.
  esc() { printf '%s' "$1" | sed -e 's/%/%%/g' -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
  extra=""
  for var in SPINFLIP_HOME PORT SPINFLIP_TMUX_SOCKET; do
    if [ -n "${!var:-}" ]; then
      extra+="Environment=\"$var=$(esc "${!var}")\""$'\n'
    fi
  done
  unit_text=$(
    REPO_E=$(esc "$REPO") NODE_E=$(esc "$(command -v node)") PATH_E=$(esc "$PATH") EXTRA="$extra" \
      node -e '
        const fs = require("fs")
        const t = fs.readFileSync(process.argv[1], "utf8")
        process.stdout.write(t
          .replace(/@REPO@/g, () => process.env.REPO_E)
          .replace(/@NODE@/g, () => process.env.NODE_E)
          .replace(/@PATH@/g, () => process.env.PATH_E)
          .replace(/@EXTRA_ENV@\n/g, () => process.env.EXTRA))
      ' "$REPO/scripts/spinflip.service"
  )
  mkdir -p "$UNIT_DIR"
  if [ -f "$UNIT" ] && [ "$(cat "$UNIT")" = "$unit_text" ]; then
    say "Service: $UNIT is up to date"
    changed=0
  else
    printf '%s\n' "$unit_text" >"$UNIT"
    say "Service: wrote $UNIT"
    changed=1
  fi
  systemctl --user daemon-reload
  if ! systemctl --user is-enabled --quiet spinflip.service; then
    systemctl --user enable spinflip.service >/dev/null 2>&1
    say "Service: enabled (starts with your user session)"
  fi
  if ! systemctl --user is-active --quiet spinflip.service; then
    systemctl --user start spinflip.service
    say "Service: started"
  elif [ "$changed" = 1 ]; then
    systemctl --user restart spinflip.service
    say "Service: restarted with the new unit"
  else
    say "Service: already running"
  fi
  if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != yes ]; then
    warn "lingering is off, so the service stops when you log out (and on WSL, when the last terminal closes)."
    warn "Turn it on with: sudo loginctl enable-linger $(id -un)"
  fi
  say ""
  say "Done. SpinFlip runs as a service: systemctl --user status spinflip"
  say "Logs: journalctl --user -t spinflip -f"
  envp=""
  for var in SPINFLIP_HOME PORT; do
    [ -n "${!var:-}" ] && envp+="$var=${!var} "
  done
  say "To log in, run this and open the URL it prints: cd $REPO && ${envp}yarn login-url"
else
  say ""
  say "Done. Start SpinFlip with: cd $REPO && yarn start"
  say "Then open the login URL it prints (or run: yarn login-url)."
  say "To run it as a background service instead: scripts/install.sh --service"
fi
