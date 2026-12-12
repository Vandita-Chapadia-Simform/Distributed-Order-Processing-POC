#!/usr/bin/env bash
# Table test for guard-git.sh. Run: .claude/hooks/guard-git.test.sh
cd "$(dirname "$0")" || exit 1
fail=0
check() { # expected command
  got=$(jq -n --arg c "$2" '{tool_name:"Bash",tool_input:{command:$c}}' | ./guard-git.sh | jq -r '.hookSpecificOutput.permissionDecision // "allow"')
  got=${got:-allow}  # an allowed command produces no output
  if [ "$got" = "$1" ]; then printf 'ok    %-5s %s\n' "$got" "$2"; else printf 'WRONG %-5s (want %s) %s\n' "$got" "$1" "$2"; fail=1; fi
}

# The current branch decides a bare push, so test from a neutral place: only explicit refspecs here.
check allow "git push -u origin 2-walking-skeleton-infra-monorepo-ci"
check allow "git push -u origin 2-walking-skeleton && gh pr create --base main --title x"
check allow "gh pr create --base main --title x"
check allow "git push -u origin feature/main-menu"
check allow "git status && rm -f x"
check allow "git commit -m 'avoid git reset --hard'"
check allow "git reset --soft HEAD~1"
check allow "git clean -n"
check allow "git branch -d foo"
check deny  "git push --force origin x"
check deny  "git push -f"
check deny  "cd x && git push --force-with-lease"
check deny  "git push origin main"
check deny  "git push origin HEAD:main"
check deny  "git push origin refs/heads/main"
check deny  "git reset --hard HEAD~1"
check deny  "git clean -fd"
check deny  "git branch -D foo"
exit $fail
