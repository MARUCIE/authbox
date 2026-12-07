#!/usr/bin/env bash
set -euo pipefail

BASE=""
HEAD="HEAD"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base)
      BASE="$2"; shift 2 ;;
    --head)
      HEAD="$2"; shift 2 ;;
    *)
      echo "Unknown arg: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "${BASE}" ]]; then
  echo "ERROR: --base <sha> is required" >&2
  exit 2
fi

if [[ ! -d postmortem ]]; then
  echo "PASS (no postmortem directory)";
  exit 0
fi

shopt -s nullglob
pm_files=(postmortem/PM-*.md)
if [[ ${#pm_files[@]} -eq 0 ]]; then
  echo "PASS (no postmortem files)";
  exit 0
fi

# Every trigger is evaluated with rg; without it nothing can be checked, so
# the gate must not report PASS.
if ! command -v rg >/dev/null 2>&1; then
  echo "ERROR: rg (ripgrep) is required to evaluate postmortem triggers" >&2
  exit 2
fi

# Scan ADDED lines only: a trigger means "this pattern must not be
# (re)introduced", so a change that removes the pattern must not trip it.
# Added lines are the "+" lines inside hunks; the "+++ b/path" file header
# precedes the first "@@" of each file and is skipped. The leading "+" is
# stripped so the file holds the added text itself. Triggers are matched one
# line at a time (rg without -U), so a [\s\S]+ or \s* trigger never joins
# unrelated added lines, hunks or files. Postmortem files are excluded so
# triggers never match themselves. git diff failing (e.g. an unknown --base)
# aborts the gate via pipefail instead of passing.
added_file=$(mktemp)
trap 'rm -f "$added_file"' EXIT

git diff --no-color --no-ext-diff "${BASE}..${HEAD}" -- . ':!postmortem/*' \
  | awk '/^diff --git /{ h = 0; next } /^@@/{ h = 1; next } h && /^\+/{ print substr($0, 2) }' \
  > "$added_file"

hits=0
errors=0
for pm in "${pm_files[@]}"; do
  # rg exits 1 when a PM file has no triggers; anything above 1 is an error.
  # --no-line-number: an "NN:" prefix would survive the strip below and make
  # every trigger silently unmatchable.
  rc=0
  trigger_lines=$(rg --no-config --no-line-number --no-filename \
    -e '^TRIGGER_REGEX:' -- "$pm") || rc=$?
  if [[ $rc -gt 1 ]]; then
    echo "ERROR pm=$pm cannot read triggers (rg exit $rc)" >&2
    errors=1
    continue
  fi

  while IFS= read -r line; do
    regex=${line#TRIGGER_REGEX:}
    regex=${regex#"${regex%%[! ]*}"}
    [[ -n "$regex" ]] || continue

    # -e keeps a pattern starting with "-" from being parsed as a flag; -a
    # reads the added lines as text even if they hold a NUL byte. Exit 0 is a
    # hit, 1 no match, and anything else (an invalid regex) means the trigger
    # was not evaluated.
    rc=0
    rg --no-config -q -a -e "$regex" -- "$added_file" || rc=$?
    case $rc in
      0)
        echo "HIT pm=$pm regex=$regex"
        hits=1
        ;;
      1) ;;
      *)
        echo "ERROR pm=$pm regex=$regex (rg exit $rc: invalid trigger)" >&2
        errors=1
        ;;
    esac
  done <<<"$trigger_lines"
done

if [[ $errors -ne 0 ]]; then
  echo "FAIL (triggers could not be evaluated)"
  exit 2
fi

if [[ $hits -ne 0 ]]; then
  echo "FAIL"
  exit 1
fi

echo "PASS"
