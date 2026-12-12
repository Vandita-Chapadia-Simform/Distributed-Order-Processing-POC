#!/usr/bin/env bash
# PreToolUse (Bash): deny destructive git commands and any push to main.
# Each rule inspects only its own git command (up to the next ; & | or newline),
# so other commands chained in the same line (gh pr create --base main) never trigger it.
cmd=$(jq -r '.tool_input.command // empty')
[ -z "$cmd" ] && exit 0

deny() {
  jq -n --arg r "$1" '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$r}}'
  exit 0
}

# Print every "git <sub> ..." command of the line that uses the given subcommand.
# Quoted text (commit messages, PR titles) is dropped first so words inside it never match.
unquoted=$(sed -E "s/'[^']*'//g; s/\"[^\"]*\"//g" <<<"$cmd")
segments() { grep -oE "git[[:space:]]+$1\b[^;&|]*" <<<"$unquoted"; }

while IFS= read -r s; do
  grep -Eq '[[:space:]]--force([[:space:]]|=|$)|[[:space:]]--force-with-lease|[[:space:]]-[a-zA-Z]*f[a-zA-Z]*([[:space:]]|$)' <<<"$s" \
    && deny "Force-push is blocked. Push with a plain 'git push -u origin <branch>'."
done < <(segments push)

while IFS= read -r s; do
  grep -Eq -- '--hard' <<<"$s" && deny "'git reset --hard' is blocked. Use 'git restore' for files or 'git revert' for commits."
done < <(segments reset)

while IFS= read -r s; do
  grep -Eq '[[:space:]]-[a-zA-Z]*f' <<<"$s" && deny "'git clean -f' is blocked. Remove named files explicitly, or run 'git clean -n' to preview."
done < <(segments clean)

while IFS= read -r s; do
  grep -Eq '[[:space:]]-[a-zA-Z]*D' <<<"$s" && deny "'git branch -D' is blocked. Use 'git branch -d', which refuses unmerged branches."
done < <(segments branch)

while IFS= read -r s; do
  branch=$(git -C "${CLAUDE_PROJECT_DIR:-.}" branch --show-current 2>/dev/null)
  if grep -Eq '(^|[[:space:]:/])(main|master)([[:space:]]|$)' <<<"$s" || [ "$branch" = main ] || [ "$branch" = master ]; then
    deny "Pushing to main is blocked. Push the issue branch and open a PR with /create-pr."
  fi
done < <(segments push)
exit 0
