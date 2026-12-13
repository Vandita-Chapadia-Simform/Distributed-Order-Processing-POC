#!/usr/bin/env bash
# Scenario: a command that can never be processed. It goes straight to the dead letter queue, an Operator sees it
# in ops-api, and discards it. Nothing is left behind.
. "$(dirname "$0")/lib.sh"; require_stack
curl -fsS -m 3 "$OPS_URL/health" >/dev/null 2>&1 || { echo "ops-api is not up at $OPS_URL"; exit 1; }
OPERATOR=${OPERATOR:-demo-operator}
DLQ=inventory.commands.dlq

id=""
# A failed run must not leave the dead letter behind for the next one.
cleanup() { [ -z "$id" ] || curl -s -o /dev/null -X DELETE "$OPS_URL/dead-letters/$DLQ/$id" -H "X-Operator-Id: $OPERATOR"; }
trap cleanup EXIT

say "Publish a command of a type inventory-service does not know (ShipStock)"
id="demo-unreadable-$(date +%s%N)"
body=$(jq -cn --arg id "$id" '{messageId: $id, schemaVersion: 1, type: "ShipStock"}')
routed=$(jq -cn --arg p "$body" '{properties: {delivery_mode: 2, content_type: "application/json"}, routing_key: "inventory.reserve", payload_encoding: "string", payload: $p}' \
  | curl -s -u guest:guest -X POST "$RABBIT_API/exchanges/$RABBIT_VHOST/commands/publish" -H 'Content-Type: application/json' -d @- | jq -r '.routed // empty')
[ "$routed" = true ] && pass "it was published" || { bad "it was not routed"; finish; }

say "It is not retried: it lands in $DLQ at once, with its failure context"
found=""
for _ in $(seq 1 80); do
  found=$(curl -s "$OPS_URL/dead-letters?queue=$DLQ" | jq -c --arg id "$id" '[.deadLetters[] | select(.id == $id)][0] // empty'); [ -n "$found" ] && break; sleep 0.25
done
[ -n "$found" ] || { bad "it never reached $DLQ"; finish; }
echo "$found" | jq '{id, routingKey, attempts, failureReason, failedService, replayCount}'
jq -e '.attempts == 1 and .failedService == "inventory-service" and (.failureReason | startswith("unknown message type"))' <<<"$found" >/dev/null \
  && pass "one attempt, failed in inventory-service, reason on the record" || bad "unexpected dead letter"

say "The Operator discards it (replaying would only fail again)"
code=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$OPS_URL/dead-letters/$DLQ/$id" -H "X-Operator-Id: $OPERATOR")
[ "$code" = 204 ] && pass "discarded (204)" || bad "discard answered $code"
left=$(curl -s "$OPS_URL/dead-letters?queue=$DLQ" | jq --arg id "$id" '[.deadLetters[] | select(.id == $id)] | length')
[ "$left" = 0 ] && pass "nothing is left in the DLQ" || bad "it is still there"

say "And the audit log says who did it"
curl -s "$OPS_URL/audit?limit=20" | jq -c --arg id "$id" '.entries[] | select(.id == $id) | {action, operator: .operator.id, queue}'
curl -s "$OPS_URL/audit?limit=50" | jq -e --arg id "$id" --arg op "$OPERATOR" 'any(.entries[]; .id == $id and .action == "discard" and .operator.id == $op)' >/dev/null \
  && pass "the discard is recorded against $OPERATOR" || bad "no audit entry"
finish
