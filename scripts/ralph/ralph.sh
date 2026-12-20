#!/usr/bin/env bash
# Ralph Wiggum loop for the NestJS migration (docs/design/nestjs-migration.md).
# Runs Claude headless on scripts/ralph/PROMPT.md over and over. Each iteration has a fresh context,
# does one slice and commits; the state lives in scripts/ralph/progress.md and git. The loop stops on
# COMPLETE, BLOCKED, a missing marker, a dirty tree, two iterations in a row with no commit, or the
# iteration limit.
#
# Usage: scripts/ralph/ralph.sh [max-iterations]      (default 10)
# Env:   RALPH_MODEL              model passed to claude (default: the CLI's default)
#        RALPH_PERMISSION_MODE    default acceptEdits; tools outside the allow-list below are denied
#        RALPH_SKIP_INFRA_CHECK=1 skip the Postgres/Redis/RabbitMQ port check
# Before the first run: fill in the issue numbers and gates in progress.md, commit, and run `pnpm infra:up`.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
dir=scripts/ralph
max=${1:-10}
mode=${RALPH_PERMISSION_MODE:-acceptEdits}

command -v claude >/dev/null || { echo "claude CLI not found on PATH"; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "Working tree is dirty. Commit or stash first, so each iteration's commit is its own."; exit 1; }

if [ "${RALPH_SKIP_INFRA_CHECK:-0}" != 1 ]; then
  for port in 5433 6379 5672; do
    (exec 3<>"/dev/tcp/localhost/$port") 2>/dev/null || { echo "Nothing listening on localhost:$port. Run: pnpm infra:up"; exit 1; }
  done
fi

base=$(git branch --show-current)
allowed=(Read Edit Write Glob Grep
  "Bash(pnpm *)" "Bash(git *)" "Bash(gh issue view *)" "Bash(node *)"
  "Bash(ls *)" "Bash(cat *)" "Bash(head *)" "Bash(tail *)" "Bash(grep *)" "Bash(find *)" "Bash(wc *)" "Bash(diff *)")
denied=("Bash(git push *)" "Bash(gh pr *)" "Bash(gh issue create *)" "Bash(gh issue edit *)" "Bash(gh issue close *)"
  "Bash(docker *)" "Bash(sudo *)")
args=(-p --permission-mode "$mode" --allowedTools "${allowed[@]}" --disallowedTools "${denied[@]}")
[ -n "${RALPH_MODEL:-}" ] && args+=(--model "$RALPH_MODEL")

mkdir -p "$dir/logs"
stalls=0
for ((i = 1; i <= max; i++)); do
  head_before=$(git rev-parse HEAD)
  log="$dir/logs/$(date +%Y%m%d-%H%M%S)-iter$i.log"
  printf '\n=== Ralph iteration %d/%d on %s (log: %s)\n' "$i" "$max" "$(git branch --show-current)" "$log"

  prompt="$(cat "$dir/PROMPT.md")

Base branch for step 0: $base"
  claude "${args[@]}" "$prompt" 2>&1 | tee "$log"
  code=${PIPESTATUS[0]}

  marker=$(grep -oE '<ralph>[^<]*</ralph>' "$log" | tail -1)
  case "$marker" in
    '<ralph>COMPLETE</ralph>') echo "Ralph: every step is done. Review the stacked branches and open PRs with /create-pr."; exit 0 ;;
    '<ralph>BLOCKED'*) reason=${marker#<ralph>BLOCKED: }; echo "Ralph blocked: ${reason%</ralph>}"; echo "Resolve it (see $dir/progress.md), commit, and run again."; exit 2 ;;
    '<ralph>STEP_DONE</ralph>' | '<ralph>PROGRESS</ralph>') ;;
    *) echo "Ralph: no marker in the output (claude exit $code). Stopping. See $log"; exit 1 ;;
  esac

  [ -z "$(git status --porcelain)" ] || { echo "Ralph: the iteration left uncommitted changes. Stopping. See $log"; exit 1; }
  if [ "$(git rev-parse HEAD)" = "$head_before" ]; then
    stalls=$((stalls + 1))
    [ $stalls -ge 2 ] && { echo "Ralph: two iterations in a row with no commit. Stopping."; exit 1; }
  else
    stalls=0
  fi
done
echo "Ralph: reached $max iterations. Run again to continue."
