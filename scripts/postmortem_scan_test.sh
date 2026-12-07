#!/usr/bin/env bash
# Regression test for scripts/postmortem_scan.sh.
# Builds throwaway git repos under $TMPDIR (never touches this repo's history)
# and asserts the gate's verdict for added / removed / context lines.
set -euo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/postmortem_scan.sh"
fails=0

# new_repo [trigger-file-body]: base commit with one PM file and code.txt.
new_repo() {
  local dir body=${1:-'TRIGGER_REGEX: dangerous_call\('}
  dir=$(mktemp -d)
  git -C "$dir" init -q
  git -C "$dir" config user.email test@example.invalid
  git -C "$dir" config user.name test
  git -C "$dir" config commit.gpgsign false
  mkdir -p "$dir/postmortem"
  printf '# PM\n\n%s\n' "$body" > "$dir/postmortem/PM-test.md"
  printf 'line one\n' > "$dir/code.txt"
  git -C "$dir" add -A
  git -C "$dir" commit -qm base
  echo "$dir"
}

# expect <name> <want_exit> <want_hit:yes|no> <repo>
expect() {
  local name=$1 want_exit=$2 want_hit=$3 dir=$4 out rc
  set +e
  out=$(cd "$dir" && bash "$SCRIPT" --base HEAD~1 --head HEAD 2>&1)
  rc=$?
  set -e
  local got_hit=no
  [[ "$out" == *"HIT pm=postmortem/PM-test.md regex=dangerous_call\\("* ]] && got_hit=yes
  if [[ $rc -eq $want_exit && $got_hit == "$want_hit" ]]; then
    echo "ok   $name"
  else
    echo "FAIL $name: exit=$rc (want $want_exit) hit=$got_hit (want $want_hit)"
    printf '%s\n' "$out" | sed 's/^/     | /'
    fails=1
  fi
  rm -rf "$dir"
}

# 1. Canary: an added line matching a trigger must be reported.
d=$(new_repo)
printf 'line one\ndangerous_call(x)\n' > "$d/code.txt"
git -C "$d" commit -qam add
expect "added line trips trigger" 1 yes "$d"

# 2. Removing the pattern must not trip the trigger.
d=$(new_repo)
printf 'line one\ndangerous_call(x)\n' > "$d/code.txt"
git -C "$d" commit -qam seed
printf 'line one\n' > "$d/code.txt"
git -C "$d" commit -qam remove
expect "removed line passes" 0 no "$d"

# 3. An unchanged context line next to an edit must not trip the trigger.
d=$(new_repo)
printf 'dangerous_call(x)\nline one\n' > "$d/code.txt"
git -C "$d" commit -qam seed
printf 'dangerous_call(x)\nline two\n' > "$d/code.txt"
git -C "$d" commit -qam edit
expect "context line passes" 0 no "$d"

# 4. An added line whose content itself starts with "++" is still an addition.
d=$(new_repo)
printf 'line one\n++dangerous_call(x)\n' > "$d/code.txt"
git -C "$d" commit -qam add
expect "added '++' line trips trigger" 1 yes "$d"

# 5. Changes under postmortem/ never trip their own triggers.
d=$(new_repo)
printf 'dangerous_call(x)\n' > "$d/postmortem/notes.txt"
git -C "$d" add -A
git -C "$d" commit -qm pm
expect "postmortem/ excluded" 0 no "$d"

# 6. An unresolvable base must fail the gate, never report PASS.
d=$(new_repo)
set +e
out=$(cd "$d" && bash "$SCRIPT" --base no-such-ref --head HEAD 2>&1)
rc=$?
set -e
if [[ $rc -ne 0 && "$out" != *PASS* ]]; then
  echo "ok   bad base fails closed"
else
  echo "FAIL bad base fails closed: exit=$rc"
  printf '%s\n' "$out" | sed 's/^/     | /'
  fails=1
fi
rm -rf "$d"

# expect_error <name> <repo> [env PATH override]: the gate must exit 2 with
# no PASS line, because a trigger it cannot evaluate must never pass silently.
expect_error() {
  local name=$1 dir=$2 path=${3:-$PATH} out rc
  set +e
  out=$(cd "$dir" && PATH=$path "$BASH" "$SCRIPT" --base HEAD~1 --head HEAD 2>&1)
  rc=$?
  set -e
  if [[ $rc -eq 2 && "$out" != *PASS* ]]; then
    echo "ok   $name"
  else
    echo "FAIL $name: exit=$rc (want 2, no PASS)"
    printf '%s\n' "$out" | sed 's/^/     | /'
    fails=1
  fi
  rm -rf "$dir"
}

# 7. An invalid trigger regex is an error, not a silent "no match".
d=$(new_repo 'TRIGGER_REGEX: dangerous_call(')
printf 'line one\ndangerous_call(x)\n' > "$d/code.txt"
git -C "$d" commit -qam add
expect_error "invalid trigger regex fails closed" "$d"

# 8. A trigger starting with "-" is a pattern, not an rg flag.
d=$(new_repo 'TRIGGER_REGEX: --force')
printf 'line one\ngit push --force\n' > "$d/code.txt"
git -C "$d" commit -qam add
set +e
out=$(cd "$d" && bash "$SCRIPT" --base HEAD~1 --head HEAD 2>&1)
rc=$?
set -e
if [[ $rc -eq 1 && "$out" == *"HIT pm=postmortem/PM-test.md regex=--force"* ]]; then
  echo "ok   leading-dash trigger matches"
else
  echo "FAIL leading-dash trigger matches: exit=$rc (want 1 with HIT)"
  printf '%s\n' "$out" | sed 's/^/     | /'
  fails=1
fi
rm -rf "$d"

# 9. Without rg the gate cannot evaluate any trigger and must not PASS.
d=$(new_repo)
printf 'line one\ndangerous_call(x)\n' > "$d/code.txt"
git -C "$d" commit -qam add
# Same PATH, but every directory holding rg is swapped for a copy without it.
rgdir=$(cd -P "$(dirname "$(command -v rg)")" && pwd -P)
shim=$(mktemp -d)
for f in "$rgdir"/*; do [[ ${f##*/} == rg ]] || ln -s "$f" "$shim/"; done
norg_path=""
IFS=: read -ra path_dirs <<<"$PATH"
for p in "${path_dirs[@]}"; do
  [[ -d "$p" && "$(cd -P "$p" && pwd -P)" == "$rgdir" ]] && p=$shim
  norg_path=${norg_path:+$norg_path:}$p
done
expect_error "missing rg fails closed" "$d" "$norg_path"
rm -rf "$shim"

# 10. Triggers are matched one added line at a time: a statement on one
# added line trips a [\s\S]+ trigger.
d=$(new_repo 'TRIGGER_REGEX: CREATE\s+INDEX[\s\S]+WHERE[\s\S]+\bNOW\s*\(')
# The SQL call is filled in through %s so this file's own added lines never
# match the trigger when the release gate scans a diff that adds this test.
printf 'line one\nCREATE INDEX i ON t(x) WHERE ts > %s();\n' NOW > "$d/code.txt"
git -C "$d" commit -qam add
set +e
out=$(cd "$d" && bash "$SCRIPT" --base HEAD~1 --head HEAD 2>&1)
rc=$?
set -e
if [[ $rc -eq 1 && "$out" == *"HIT pm=postmortem/PM-test.md"* ]]; then
  echo "ok   single-line partial index trips trigger"
else
  echo "FAIL single-line partial index trips trigger: exit=$rc (want 1 with HIT)"
  printf '%s\n' "$out" | sed 's/^/     | /'
  fails=1
fi
rm -rf "$d"

# expect_pass <name> <repo>: the gate must exit 0 with PASS and no HIT.
expect_pass() {
  local name=$1 dir=$2 out rc
  set +e
  out=$(cd "$dir" && bash "$SCRIPT" --base HEAD~1 --head HEAD 2>&1)
  rc=$?
  set -e
  if [[ $rc -eq 0 && "$out" == *PASS* && "$out" != *HIT* ]]; then
    echo "ok   $name"
  else
    echo "FAIL $name: exit=$rc (want 0, PASS, no HIT)"
    printf '%s\n' "$out" | sed 's/^/     | /'
    fails=1
  fi
  rm -rf "$dir"
}

# 11. A plain index followed by an unrelated WHERE ... NOW() statement in
# the same added block is not a partial index and must pass.
d=$(new_repo 'TRIGGER_REGEX: CREATE\s+INDEX[\s\S]+WHERE[\s\S]+\bNOW\s*\(')
printf 'line one\nCREATE INDEX idx_t_a ON t (a);\nDELETE FROM t WHERE ts < %s() - INTERVAL %s;\n' NOW "'1 day'" > "$d/code.txt"
git -C "$d" commit -qam add
expect_pass "trigger never joins two added lines" "$d"

# 12. A \s* trigger never joins added lines of two hunks across the
# unchanged lines between them.
d=$(new_repo 'TRIGGER_REGEX: default:\s*return\s*\{\s*allowed:\s*true')
seq 1 20 | sed 's/^/ctx /' > "$d/code.txt"
git -C "$d" commit -qam seed
{ echo 'default:'; seq 1 20 | sed 's/^/ctx /'; echo 'return { allowed: true }'; } > "$d/code.txt"
git -C "$d" commit -qam edit
expect_pass "trigger never joins two hunks" "$d"

# 13. Added lines of two different files are never joined either.
d=$(new_repo 'TRIGGER_REGEX: CREATE\s+INDEX[\s\S]+WHERE[\s\S]+\bNOW\s*\(')
printf 'CREATE INDEX i ON t(x);\n' > "$d/a.sql"
printf 'SELECT 1 WHERE ts > NOW();\n' > "$d/b.sql"
git -C "$d" add -A
git -C "$d" commit -qm add
expect_pass "trigger never joins two files" "$d"

# 14. A runner whose git config forces colour must still see added lines:
# ANSI codes in front of "@@" and "+" would hide every addition from the
# filter, and the gate would PASS a change that adds a trigger.
d=$(new_repo)
git -C "$d" config color.ui always
git -C "$d" config color.diff always
printf 'line one\ndangerous_call(x)\n' > "$d/code.txt"
git -C "$d" commit -qam add
expect "forced colour still trips trigger" 1 yes "$d"

# 15. A configured external diff tool must not replace the unified diff the
# filter reads: one that prints nothing would make every change PASS.
d=$(new_repo)
printf '#!/bin/sh\nexit 0\n' > "$d/.git/silent-diff"
chmod +x "$d/.git/silent-diff"
git -C "$d" config diff.external "$d/.git/silent-diff"
printf 'line one\ndangerous_call(x)\n' > "$d/code.txt"
git -C "$d" commit -qam add
expect "external diff tool still trips trigger" 1 yes "$d"

if [[ $fails -ne 0 ]]; then
  echo "postmortem_scan_test: FAIL"
  exit 1
fi
echo "postmortem_scan_test: PASS"
