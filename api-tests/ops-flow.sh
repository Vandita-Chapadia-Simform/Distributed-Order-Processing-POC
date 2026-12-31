#!/usr/bin/env bash
# Inspect, replay and discard a dead letter through ops-api.
# Run: ./api-tests/ops-flow.sh   (stack must be up; OPS_URL / ORDER_URL / QUERY_URL / NOTIFICATION_URL / RABBIT_API / RABBIT_VHOST / REDIS_HOST / REDIS_PORT override the defaults)
# Each run leaves one unreadable event in the orders.events Stream, which is never trimmed: a rebuild lists it again.
cd "$(dirname "$0")/.." || exit 1
OPS_URL=${OPS_URL:-http://localhost:3006}
ORDER_URL=${ORDER_URL:-http://localhost:3001}
QUERY_URL=${QUERY_URL:-http://localhost:3002}
NOTIFICATION_URL=${NOTIFICATION_URL:-http://localhost:3005}
REDIS_HOST=${REDIS_HOST:-localhost}
REDIS_PORT=${REDIS_PORT:-6379}
RABBIT_API=${RABBIT_API:-http://localhost:15672/api}
RABBIT_VHOST=${RABBIT_VHOST:-%2F} # the vhost of the stack under test: %2F is the default one, which is where `pnpm up` runs
DLQ=inventory.commands.dlq
OPERATOR=ops-flow-$(date +%s)
fail=0
cmd() { BASE_URL=$OPS_URL ./scripts/api.sh "${@:1}" || fail=1; }

# The dead letter's replay count once it is back in the DLQ, or empty.
parked() { # id
  curl -s "$OPS_URL/dead-letters?queue=$DLQ" | jq -r --arg id "$1" '[.deadLetters[] | select(.id == $id)][0].replayCount // empty'
}
wait_parked() { # id replayCount
  for _ in $(seq 1 80); do
    [ "$(parked "$1")" = "$2" ] && return 0
    sleep 0.25
  done
  return 1
}

cmd GET /stats --name "stats report queue depths and failure counts" --status 200 \
  --jq '(.rabbitmq | length) >= 15 and (.bullmq | map(.name) | sort) == ["payment-deadline","reservation-deadline","send-email"] and (.deadLetters | type) == "number"'
cmd GET /dead-letters --name "dead letters can be listed" --status 200 --jq '.deadLetters | type == "array"'
cmd GET "/dead-letters?queue=no.such.queue" --name "an unknown queue is 404" --status 404

# A command that can never be processed: unknown type, so it goes straight to the DLQ.
id="ops-$(date +%s%N)"
body=$(jq -cn --arg id "$id" '{messageId: $id, schemaVersion: 1, type: "ShipStock"}')
routed=$(jq -cn --arg p "$body" '{properties: {delivery_mode: 2, content_type: "application/json"}, routing_key: "inventory.reserve", payload_encoding: "string", payload: $p}' \
  | curl -s -u guest:guest -X POST "$RABBIT_API/exchanges/$RABBIT_VHOST/commands/publish" -H 'Content-Type: application/json' -d @- | jq -r '.routed // empty')
if [ "$routed" = true ]; then echo "PASS  unreadable command published"; else echo "FAIL  unreadable command was not routed"; fail=1; fi
if wait_parked "$id" 0; then echo "PASS  it reached the DLQ and is listed"; else echo "FAIL  $id never showed in $DLQ"; fail=1; fi
item=$(curl -s "$OPS_URL/dead-letters?queue=$DLQ" | jq -c --arg id "$id" '[.deadLetters[] | select(.id == $id)][0]')
if jq -e '.source == "rabbitmq" and .routingKey == "inventory.reserve" and .attempts == 1 and .failedService == "inventory-service" and (.failureReason | startswith("unknown message type")) and .payload.type == "ShipStock" and (.failedAt != null)' <<<"$item" >/dev/null; then
  echo "PASS  the listing shows its id, routing key, attempt count, reason, service and payload"
else echo "FAIL  unexpected listing: $item"; fail=1; fi

cmd POST "/dead-letters/$DLQ/$id/replay" --name "replay needs an operator" --status 400 --jq '.error == "operator_required"'

# Replay until the limit: each time it returns to inventory.commands, fails again, and lands back in the DLQ one replay older.
for n in 1 2 3 4 5; do
  cmd POST "/dead-letters/$DLQ/$id/replay" -H "X-Operator-Id: $OPERATOR" --name "replay $n goes back to its original queue" --status 200 --jq ".replayed == 1 and .results[0].replayCount == $n"
  if wait_parked "$id" "$n"; then echo "PASS  it failed again and is back in the DLQ, replay count $n"; else echo "FAIL  $id did not come back to the DLQ after replay $n"; fail=1; fi
done
cmd POST "/dead-letters/$DLQ/$id/replay" -H "X-Operator-Id: $OPERATOR" --name "a sixth replay is refused" --status 409 --jq '.refused == 1 and .results[0].outcome == "refused"'
cmd POST "/dead-letters/replay?queue=$DLQ" -H "X-Operator-Id: $OPERATOR" --name "replay all refuses what is at the limit and leaves it parked" --status 200 --jq ".refused >= 1 and (.results | map(select(.id == \"$id\" and .outcome == \"refused\")) | length) == 1"
if [ "$(parked "$id")" = 5 ]; then echo "PASS  it is still parked with replay count 5"; else echo "FAIL  $id is no longer parked at 5"; fail=1; fi

cmd DELETE "/dead-letters/$DLQ/$id" --name "discard needs an operator" --status 400
cmd DELETE "/dead-letters/$DLQ/$id" -H "X-Operator-Id: $OPERATOR" --name "discard removes it" --status 204
if [ -z "$(parked "$id")" ]; then echo "PASS  it is no longer listed"; else echo "FAIL  $id is still listed after discard"; fail=1; fi
cmd DELETE "/dead-letters/$DLQ/$id" -H "X-Operator-Id: $OPERATOR" --name "discarding it again is 404" --status 404

entries=$(curl -s "$OPS_URL/audit?limit=100" | jq -c --arg id "$id" --arg op "$OPERATOR" '[.entries[] | select(.id == $id and .operator.id == $op)]')
if jq -e '(map(select(.action == "replay")) | length) == 5 and (map(select(.action == "discard")) | length) == 1 and all(.[]; .operator.kind == "operator" and .queue == "inventory.commands.dlq")' <<<"$entries" >/dev/null; then
  echo "PASS  the audit log records 5 replays and the discard against the operator"
else echo "FAIL  unexpected audit entries: $entries"; fail=1; fi

# A Stream event nobody can read, for a made-up Order: a Dead letter in each consumer group, while other Orders carry on.
order=$(cat /proc/sys/kernel/random/uuid)
entry=""
if exec 3<>"/dev/tcp/$REDIS_HOST/$REDIS_PORT"; then
  printf 'XADD orders.events * eventId ops-flow type OrderPlaced streamId %s version 1 data not-json\r\n' "$order" >&3
  read -r -t 5 _ <&3 && read -r -t 5 entry <&3 # "$<length>", then the id
  entry=${entry%$'\r'}
  exec 3>&-
fi
if [[ $entry =~ ^[0-9]+-[0-9]+$ ]]; then echo "PASS  unreadable event written to the Stream ($entry)"; else echo "FAIL  could not write to the Stream: $entry"; exit 1; fi

letter() { curl -s "$OPS_URL/dead-letters?queue=$1" | jq -c --arg id "$entry" '[.deadLetters[] | select(.id == $id)][0] // empty'; }
wait_letter() { # queue replayCount
  for _ in $(seq 1 80); do
    [ "$(letter "$1" | jq -r .replayCount)" = "$2" ] && return 0
    sleep 0.25
  done
  return 1
}
for group in projector analytics notifications; do
  queue=orders.events.$group.dlq
  if wait_letter "$queue" 0 && letter "$queue" | jq -e '.source == "stream" and .routingKey == "OrderPlaced" and .attempts == 1 and (.failureReason | contains("not JSON")) and .payload == "not-json"' >/dev/null; then
    echo "PASS  it is a dead letter of the $group group, with its reason and payload"
  else echo "FAIL  unexpected dead letter in $queue: $(letter "$queue")"; fail=1; fi
done

other=$(curl -s -X POST "$ORDER_URL/orders" -H "Idempotency-Key: $OPERATOR" -H "X-Customer-Id: $OPERATOR" -H 'Content-Type: application/json' -d '{"lines":[{"sku":"SKU-WIDGET","qty":1}],"simulate":"success"}' | jq -r '.orderId // empty')
done_=""
for _ in $(seq 1 120); do
  if [ "$(curl -s "$QUERY_URL/orders/$other" | jq -r '.status // empty')" = Confirmed ] && [ "$(curl -s "$NOTIFICATION_URL/orders/$other/emails" | jq -r '.emails[0].status // empty')" = sent ]; then done_=1; break; fi
  sleep 0.25
done
if [ -n "$other" ] && [ -n "$done_" ]; then echo "PASS  another order placed after it is Confirmed and its email sent"; else echo "FAIL  order $other did not get past the unreadable event"; fail=1; fi
BASE_URL=$QUERY_URL ./scripts/api.sh GET /admin/read-models --name "both read models run on, with a blocked order" --status 200 --jq 'all(.readModels[]; .state == "running" and .blockedOrders >= 1)' || fail=1

for group in projector analytics notifications; do
  queue=orders.events.$group.dlq
  cmd POST "/dead-letters/$queue/$entry/replay" -H "X-Operator-Id: $OPERATOR" --name "replay hands it to the $group consumer" --status 200 --jq '.replayed == 1 and .results[0].replayCount == 1'
  if wait_letter "$queue" 1; then echo "PASS  it failed again and is back, replay count 1"; else echo "FAIL  $entry did not come back to $queue"; fail=1; fi
  cmd DELETE "/dead-letters/$queue/$entry" -H "X-Operator-Id: $OPERATOR" --name "discard removes it from the $group group" --status 204
  if [ -z "$(letter "$queue")" ]; then echo "PASS  it is no longer listed"; else echo "FAIL  $entry is still in $queue"; fail=1; fi
done

exit $fail
