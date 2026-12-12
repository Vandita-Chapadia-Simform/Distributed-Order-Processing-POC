#!/usr/bin/env bash
# Send one HTTP request and assert on the response, Postman-style.
# Usage: api.sh METHOD PATH [options]
#   -d JSON          request body (sets Content-Type: application/json)
#   -H "Name: val"   extra header (repeatable)
#   --status CODE    expected status (default: any 2xx)
#   --jq EXPR        jq expression over the JSON body that must be true
#   --name TEXT      label printed with the result
# Env: BASE_URL (default http://localhost:3001)
set -uo pipefail
method=${1:?METHOD required}; path=${2:?PATH required}; shift 2
body=""; headers=(); want=""; check=""; name="$method $path"
while [ $# -gt 0 ]; do
  case "$1" in
    -d) body=$2; shift 2 ;;
    -H) headers+=(-H "$2"); shift 2 ;;
    --status) want=$2; shift 2 ;;
    --jq) check=$2; shift 2 ;;
    --name) name=$2; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
args=(-sS -m 10 -X "$method" -o /dev/stderr -w '%{http_code}' "${headers[@]}")
[ -n "$body" ] && args+=(-H 'Content-Type: application/json' -d "$body")
resp=$(mktemp); trap 'rm -f "$resp"' EXIT
code=$(curl "${args[@]}" "${BASE_URL:-http://localhost:3001}$path" 2>"$resp") || { echo "FAIL  $name: request error: $(cat "$resp")"; exit 1; }
ok=1; why=""
if [ -n "$want" ]; then [ "$code" = "$want" ] || { ok=0; why="status $code, want $want"; }
else case "$code" in 2??) ;; *) ok=0; why="status $code, want 2xx" ;; esac; fi
if [ $ok = 1 ] && [ -n "$check" ]; then jq -e "$check" "$resp" >/dev/null 2>&1 || { ok=0; why="assertion failed: $check"; }; fi
if [ $ok = 1 ]; then echo "PASS  $name ($code)"; else echo "FAIL  $name: $why"; echo "      body: $(head -c 500 "$resp")"; exit 1; fi
