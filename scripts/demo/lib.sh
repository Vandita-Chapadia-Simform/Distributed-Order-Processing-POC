#!/usr/bin/env bash
# Shared by the scenario scripts in this folder. Source it: `. "$(dirname "$0")/lib.sh"`.
# Env: ORDER_URL, QUERY_URL, OPS_URL, MAILPIT_URL, RABBIT_API, RABBIT_VHOST (defaults are the ports `pnpm up` publishes).
cd "$(dirname "${BASH_SOURCE[0]}")/../.." || exit 1
ORDER_URL=${ORDER_URL:-http://localhost:3001}
QUERY_URL=${QUERY_URL:-http://localhost:3002}
OPS_URL=${OPS_URL:-http://localhost:3006}
MAILPIT_URL=${MAILPIT_URL:-http://localhost:8025}
RABBIT_API=${RABBIT_API:-http://localhost:15672/api}
RABBIT_VHOST=${RABBIT_VHOST:-%2F}
CUSTOMER=${CUSTOMER:-demo-$(date +%s)-$RANDOM}
fail=0

command -v jq >/dev/null || { echo "jq is required"; exit 1; }

say() { printf '\n==> %s\n' "$*"; }
pass() { printf 'PASS  %s\n' "$*"; }
bad() { printf 'FAIL  %s\n' "$*"; fail=1; }

# Is the stack up? Say how to start it instead of failing on the first request.
require_stack() {
  curl -fsS -m 3 "$ORDER_URL/health" >/dev/null 2>&1 && curl -fsS -m 3 "$QUERY_URL/health" >/dev/null 2>&1 \
    || { echo "The stack is not up. Start it with: pnpm up"; exit 1; }
}

# place <simulate> <sku> <qty> -> prints the order id
place() {
  curl -sS -X POST "$ORDER_URL/orders" -H "Idempotency-Key: $CUSTOMER-$RANDOM-$RANDOM" -H "X-Customer-Id: $CUSTOMER" -H 'Content-Type: application/json' \
    -d "{\"lines\":[{\"sku\":\"$2\",\"qty\":$3}],\"simulate\":\"$1\"}" | jq -r '.orderId // empty'
}

status_of() { curl -s "$QUERY_URL/orders/$1" | jq -r '.status // empty'; }

# wait_status <id> <status> <seconds>
wait_status() {
  local deadline=$((SECONDS + $3))
  while [ $SECONDS -lt $deadline ]; do
    [ "$(status_of "$1")" = "$2" ] && return 0
    sleep 0.25
  done
  return 1
}

# The order's history, one line per step: version, what happened, who did it.
show_timeline() {
  curl -s "$QUERY_URL/orders/$1/timeline" | jq -r '.entries[] | "   v\(.version)  \(.type)  (\(.actor.kind): \(.actor.id))"'
}

history_of() { curl -s "$QUERY_URL/orders/$1/timeline" | jq -r '[.entries[].type] | join(",")'; }

# expect_history <id> <comma separated types> <what it shows>
expect_history() {
  local got; got=$(history_of "$1")
  if [ "$got" = "$2" ]; then pass "$3"; else bad "$3: expected $2, got $got"; fi
}

finish() {
  if [ $fail = 0 ]; then printf '\nDone: the scenario behaved as designed.\n'; else printf '\nThe scenario did not behave as designed.\n'; fi
  exit $fail
}
