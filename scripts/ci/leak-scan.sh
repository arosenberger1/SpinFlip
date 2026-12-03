#!/usr/bin/env bash
# Private-data scan of the committed files: never commit private names, hosts,
# emails, handles or home paths. Private is not
# secret: clones, forks, backups and CI logs carry whatever is committed, and a
# repo's visibility can change.
#
#   scripts/ci/leak-scan.sh                       generic checks only
#   LEAK_DENYLIST="$(cat <file>)" scripts/ci/leak-scan.sh
#
# Generic checks (always): home directories other than placeholders, and email
# addresses other than example and no-reply ones.
# Denylist (when LEAK_DENYLIST is set): one extended regex per line (blank lines
# and # comments ignored), matched case-insensitively. It holds the actual
# private names, so it lives only in the LEAK_DENYLIST CI secret and on the
# operator's machine; it is never committed, and matches are reported by file
# and line without the matching text.
#
# Exit codes: 0 clean, 1 something found, 2 could not run.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)" || exit 2

SELF='scripts/ci/leak-scan.sh'
files() { git ls-files -z | grep -zvE "^(yarn\.lock|$SELF)\$"; }

# Placeholders that are fine in docs and tests.
HOME_OK='^(/home|/Users)/(user|<user>|runner|tester|ubuntu|example)$'
EMAIL_OK='(@example\.(com|org|net|local)|@[A-Za-z0-9.-]+\.example|@users\.noreply\.github\.com|^noreply@(anthropic|github)\.com)$'

found=0

report() { # <title> <file:line:match lines>
  [ -z "$2" ] && return 0
  found=1
  printf '\nFAIL %s:\n%s\n' "$1" "$2"
}

homes=$(files | xargs -0 grep -InoE '(/home|/Users)/[A-Za-z0-9._<>-]+' 2>/dev/null | awk -F: -v ok="$HOME_OK" '$3 !~ ok')
report 'home directories (use /home/user or ~ in docs and tests)' "$homes"

emails=$(files | xargs -0 grep -InoE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' 2>/dev/null | awk -F: -v ok="$EMAIL_OK" '$3 !~ ok')
report 'email addresses (use an example.com address)' "$emails"

if [ -n "${LEAK_DENYLIST:-}" ]; then
  pattern=$(printf '%s\n' "$LEAK_DENYLIST" | grep -vE '^[[:space:]]*(#|$)' | paste -sd '|' -)
  if [ -n "$pattern" ]; then
    # File and line only: printing the match would copy the private name into the CI log.
    hits=$(files | xargs -0 grep -InHiE -- "($pattern)" 2>/dev/null | cut -d: -f1,2)
    report 'denylisted private names (shown by file and line only)' "$hits"
    denylist="denylist: $(printf '%s\n' "$LEAK_DENYLIST" | grep -cvE '^[[:space:]]*(#|$)') patterns"
  else
    denylist='denylist: empty'
  fi
else
  denylist='denylist: skipped (LEAK_DENYLIST not set)'
fi

count=$(files | tr -cd '\0' | wc -c)
if [ "$found" -ne 0 ]; then
  printf '\nleak-scan: private data found in %s committed files (%s). Replace it with placeholders.\n' "$count" "$denylist"
  exit 1
fi
echo "leak-scan: clean ($count committed files; home paths, emails; $denylist)"
