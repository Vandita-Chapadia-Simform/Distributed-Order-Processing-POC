#!/usr/bin/env bash
# PreToolUse (Bash): deny destructive git commands and any push to main.
cmd=$(jq -r '.tool_input.command // empty')
[ -z "$cmd" ] && exit 0

deny() {
  jq -n --arg r "$1" '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$r}}'
  exit 0
}

if grep -Eq 'git[[:space:]]+push\b.*([[:space:]]--force([[:space:]]|=|$)|[[:space:]]--force-with-lease|[[:space:]]-[a-zA-Z]*f[a-zA-Z]*([[:space:]]|$))'; then deny "Force-push is blocked. Push with a plain 'git push -u origin <branch>'."; fi <<<"$cmd"
if grep -Eq 'git[[:space:]]+reset\b.*--hard' <<<"$cmd"; then deny "'git reset --hard' is blocked. Use 'git restore' for files or 'git revert' for commits."; fi
if grep -Eq 'git[[:space:]]+clean\b.*[[:space:]]-[a-zA-Z]*f' <<<"$cmd"; then deny "'git clean -f' is blocked. Remove named files explicitly, or run 'git clean -n' to preview."; fi
if grep -Eq 'git[[:space:]]+branch\b.*[[:space:]]-[a-zA-Z]*D' <<<"$cmd"; then deny "'git branch -D' is blocked. Use 'git branch -d', which refuses unmerged branches."; fi

if grep -Eq 'git[[:space:]]+push\b' <<<"$cmd"; then
  branch=$(git -C "${CLAUDE_PROJECT_DIR:-.}" branch --show-current 2>/dev/null)
  if grep -Eq '(^|[[:space:]:/])(main|master)([[:space:]]|$)' <<<"$cmd" || [ "$branch" = main ] || [ "$branch" = master ]; then
    deny "Pushing to main is blocked. Push the issue branch and open a PR with /create-pr."
  fi
fi
exit 0
