#!/usr/bin/env bash
# PostToolUse (Edit|Write): run eslint on the edited .ts file and hand failures back to Claude.
f=$(jq -r '.tool_response.filePath // .tool_input.file_path // empty')
case "$f" in *.ts) ;; *) exit 0 ;; esac
[ -f "$f" ] || exit 0
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
out=$(pnpm exec eslint --no-warn-ignored "$f" 2>&1) && exit 0
jq -n --arg r "eslint failed for $f:
$out" '{decision:"block",reason:$r}'
