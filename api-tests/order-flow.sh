#!/usr/bin/env bash
# Place orders on order-service, read them back from projector-service, and find their emails in Mailpit.
# Run: ./api-tests/order-flow.sh   (stack must be up; ORDER_URL / QUERY_URL / INVENTORY_URL / PAYMENT_URL / NOTIFICATION_URL / MAILPIT_URL / RABBIT_API / RABBIT_VHOST override the defaults)
cd "$(dirname "$0")/.." || exit 1
ORDER_URL=${ORDER_URL:-http://localhost:3001}
QUERY_URL=${QUERY_URL:-http://localhost:3002}
INVENTORY_URL=${INVENTORY_URL:-http://localhost:3003}
PAYMENT_URL=${PAYMENT_URL:-http://localhost:3004}
NOTIFICATION_URL=${NOTIFICATION_URL:-http://localhost:3005}
MAILPIT_URL=${MAILPIT_URL:-http://localhost:8025}
RABBIT_API=${RABBIT_API:-http://localhost:15672/api}
RABBIT_VHOST=${RABBIT_VHOST:-%2F} # the vhost of the stack under test: %2F is the default one, which is where `pnpm up` runs
fail=0
cmd() { BASE_URL=$1 ./scripts/api.sh "${@:2}" || fail=1; }

# Poll the query side until an order reaches a status (eventual consistency across the broker hops).
wait_status() { # id status [tries]
  for _ in $(seq 1 "${3:-60}"); do
    [ "$(curl -s "$QUERY_URL/orders/$1" | jq -r '.status // empty')" = "$2" ] && return 0
    sleep 0.25
  done
  return 1
}

# Poll Mailpit until it holds exactly one mail about an order with a word in its subject: sent, and not twice.
wait_mail() { # orderId word [tries]
  for _ in $(seq 1 "${3:-80}"); do
    n=$(curl -s "$MAILPIT_URL/api/v1/search?query=$1" | jq --arg w "$2" '[.messages[]? | select(.Subject | contains($w))] | length' 2>/dev/null)
    [ "$n" = 1 ] && return 0
    sleep 0.25
  done
  return 1
}
check_mail() { # orderId word description
  if wait_mail "$1" "$2"; then echo "PASS  $3"; else echo "FAIL  $3 (no single mail for order $1 with \"$2\" in Mailpit)"; fail=1; fi
}

key="flow-$(date +%s%N)"
body='{"lines":[{"sku":"SKU-WIDGET","qty":2},{"sku":"SKU-GADGET","qty":1}],"simulate":"success"}'

cmd "$ORDER_URL" POST /orders -d "$body" --name "missing idempotency key is rejected" --status 400
cmd "$ORDER_URL" POST /orders -H "Idempotency-Key: $key" -d '{"lines":[]}' --name "empty lines are rejected" --status 400
cmd "$ORDER_URL" POST /orders -H "Idempotency-Key: $key-u" -d '{"lines":[{"sku":"NOPE","qty":1}]}' --name "unknown sku is rejected" --status 422

resp=$(curl -s -X POST "$ORDER_URL/orders" -H "Idempotency-Key: $key" -H "X-Customer-Id: flow-customer" -H 'Content-Type: application/json' -d "$body")
id=$(jq -r '.orderId // empty' <<<"$resp")
if [ -z "$id" ]; then echo "FAIL  place order: $resp"; exit 1; fi
echo "PASS  place order -> $id"

cmd "$ORDER_URL" POST /orders -H "Idempotency-Key: $key" -H "X-Customer-Id: flow-customer" -d "$body" --name "same key returns the same order id" --status 202 --jq ".orderId == \"$id\""

# Eventual consistency: 404 with Retry-After until the projection catches up, then the summary.
ok=0
for _ in $(seq 1 40); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$QUERY_URL/orders/$id")
  [ "$code" = 200 ] && { ok=1; break; }
  sleep 0.25
done
[ $ok = 1 ] && echo "PASS  order visible on the query side" || { echo "FAIL  order $id never became visible"; fail=1; }
if wait_status "$id" Confirmed; then echo "PASS  order was reserved, paid and committed through RabbitMQ and reached Confirmed"; else echo "FAIL  order $id never reached Confirmed"; fail=1; fi
check_mail "$id" confirmed "confirmation email reached the customer through BullMQ and Mailpit, once"
cmd "$QUERY_URL" GET "/orders/$id" --name "summary is correct" --status 200 \
  --jq '.status == "Confirmed" and .customerId == "flow-customer" and .simulate == "success" and .totalCents == 8997 and (.lines | length) == 2 and .version >= 5'
cmd "$QUERY_URL" GET "/orders/$id/timeline" --name "timeline lists every step with who and when" --status 200 \
  --jq '[.entries[].type] == ["OrderPlaced","StockReserved","PaymentSucceeded","StockCommitted","OrderConfirmed"] and ([.entries[].actor.id] == ["flow-customer","inventory-service","payment-service","inventory-service","inventory-service"]) and all(.entries[]; .occurredAt != null)'
cmd "$ORDER_URL" GET "/admin/orders/$id/events" --name "raw event stream is readable through the admin endpoint" --status 200 \
  --jq '(.events | length) == 5 and .events[0].type == "OrderPlaced" and .events[4].type == "OrderConfirmed"'

# What each service recorded for the confirmed order.
cmd "$INVENTORY_URL" GET /stock --name "stock levels add up" --status 200 --jq '(.stock | length) >= 4 and all(.stock[]; .available == .onHand - .reserved)'
cmd "$INVENTORY_URL" GET /stock/SKU-SOLDOUT --name "one SKU is readable" --status 200 --jq '.sku == "SKU-SOLDOUT" and .available == 0'
cmd "$INVENTORY_URL" GET /stock/SKU-NOPE --name "an unknown SKU is 404" --status 404
cmd "$INVENTORY_URL" GET "/orders/$id/reservation" --name "the confirmed order's reservation is committed" --status 200 --jq '.status == "committed" and (.lines | length) == 2'
cmd "$PAYMENT_URL" GET "/orders/$id/payments" --name "the confirmed order was charged once and not refunded" --status 200 --jq '[.payments[] | [.kind, .status, .amountCents]] == [["charge", "succeeded", 8997]]'
cmd "$PAYMENT_URL" GET "/payments?status=lost" --name "an unknown payment status is 400" --status 400 --jq '.error == "invalid_request"'
cmd "$NOTIFICATION_URL" GET "/orders/$id/emails" --name "the confirmed order's email is recorded as sent" --status 200 --jq '[.emails[] | [.template, .status]] == [["order-confirmed", "sent"]]'
cmd "$NOTIFICATION_URL" GET "/emails?status=sent&limit=1" --name "sent emails are listed up to the limit" --status 200 --jq '(.emails | length) == 1 and .emails[0].status == "sent"'

# Flaky provider: transient failures go through the retry tiers, then the order still confirms.
flaky=$(curl -s -X POST "$ORDER_URL/orders" -H "Idempotency-Key: $key-flaky" -H 'Content-Type: application/json' -d '{"lines":[{"sku":"SKU-GADGET","qty":1}],"simulate":"flaky"}' | jq -r '.orderId // empty')
if [ -n "$flaky" ] && wait_status "$flaky" Confirmed 160; then echo "PASS  flaky payment retried and the order is Confirmed"; else echo "FAIL  flaky order $flaky never reached Confirmed"; fail=1; fi

# Declined payment: the stock is released and the order ends as PaymentFailed, with the reason in its history.
declined=$(curl -s -X POST "$ORDER_URL/orders" -H "Idempotency-Key: $key-declined" -H 'Content-Type: application/json' -d '{"lines":[{"sku":"SKU-GADGET","qty":1}],"simulate":"decline"}' | jq -r '.orderId // empty')
if [ -n "$declined" ] && wait_status "$declined" PaymentFailed; then echo "PASS  declined payment released the stock and the order is PaymentFailed"; else echo "FAIL  declined order $declined never reached PaymentFailed"; fail=1; fi
check_mail "$declined" failed "payment-failed email was sent"
cmd "$QUERY_URL" GET "/orders/$declined/timeline" --name "timeline records the decline reason and the release" --status 200 \
  --jq '([.entries[].type] | index("PaymentFailed") < index("StockReleased")) and .entries[2].payload.reason == "card_declined"'

# Payment deadline: a payment that never answers expires the order and releases its stock.
hung=$(curl -s -X POST "$ORDER_URL/orders" -H "Idempotency-Key: $key-hang" -H 'Content-Type: application/json' -d '{"lines":[{"sku":"SKU-GADGET","qty":1}],"simulate":"hang"}' | jq -r '.orderId // empty')
if [ -n "$hung" ] && wait_status "$hung" Expired 240; then echo "PASS  hung payment passed the deadline and the order is Expired"; else echo "FAIL  hung order $hung never reached Expired"; fail=1; fi
check_mail "$hung" expired "expiry email was sent"
cmd "$QUERY_URL" GET "/orders/$hung/timeline" --name "timeline shows the timeout, the release and the expiry, and no refund" --status 200 \
  --jq '[.entries[].type] == ["OrderPlaced","StockReserved","PaymentTimedOut","StockReleased","OrderExpired"]'

# Late payment: the timeout mode succeeds after the deadline, so it is recorded as late and refunded.
slow=$(curl -s -X POST "$ORDER_URL/orders" -H "Idempotency-Key: $key-timeout" -H 'Content-Type: application/json' -d '{"lines":[{"sku":"SKU-GADGET","qty":1}],"simulate":"timeout"}' | jq -r '.orderId // empty')
if [ -n "$slow" ] && wait_status "$slow" Expired 240; then echo "PASS  slow payment passed the deadline and the order is Expired"; else echo "FAIL  slow order $slow never reached Expired"; fail=1; fi
for _ in $(seq 1 480); do
  [ "$(curl -s "$QUERY_URL/orders/$slow/timeline" | jq -r '[.entries[].type] | index("PaymentRefunded") // empty')" != "" ] && break
  sleep 0.25
done
cmd "$QUERY_URL" GET "/orders/$slow/timeline" --name "late payment was recorded and refunded, and the order stayed Expired" --status 200 \
  --jq '[.entries[].type] == ["OrderPlaced","StockReserved","PaymentTimedOut","StockReleased","OrderExpired","LatePaymentIgnored","PaymentRefunded"]'
cmd "$QUERY_URL" GET "/orders/$slow" --name "the expired order is still Expired after the refund" --status 200 --jq '.status == "Expired"'

# Cancel: a confirmed order cannot be cancelled, and an unknown one is not found.
cmd "$ORDER_URL" POST "/orders/$id/cancel" --name "a confirmed order cannot be cancelled" --status 409 --jq '.error == "order_not_cancellable"'
cmd "$ORDER_URL" POST "/orders/00000000-0000-4000-8000-000000000000/cancel" --name "cancelling an unknown order is 404" --status 404
cmd "$ORDER_URL" POST "/orders/not-a-uuid/cancel" --name "cancelling a bad order id is 400" --status 400

# Cancel an order whose payment never answers: it waits for that reply, the deadline ends the wait, the stock is released.
held=$(curl -s -X POST "$ORDER_URL/orders" -H "Idempotency-Key: $key-cancel" -H 'Content-Type: application/json' -d '{"lines":[{"sku":"SKU-GADGET","qty":1}],"simulate":"hang"}' | jq -r '.orderId // empty')
if [ -n "$held" ] && wait_status "$held" StockReserved; then echo "PASS  order awaiting its payment is StockReserved"; else echo "FAIL  order $held never reached StockReserved"; fail=1; fi
cmd "$ORDER_URL" POST "/orders/$held/cancel" -H "X-Customer-Id: flow-customer" -d '{"reason":"changed my mind"}' --name "an order awaiting its payment can be cancelled" --status 202
if wait_status "$held" Cancelled 240; then echo "PASS  cancelled order released its stock and is Cancelled"; else echo "FAIL  cancelled order $held never reached Cancelled"; fail=1; fi
check_mail "$held" cancelled "cancellation email was sent"
cmd "$QUERY_URL" GET "/orders/$held/timeline" --name "timeline records who cancelled, the deadline, the release and the end" --status 200 \
  --jq '[.entries[].type] == ["OrderPlaced","StockReserved","CancellationRequested","PaymentTimedOut","StockReleased","OrderCancelled"] and .entries[2].actor.id == "flow-customer" and .entries[2].payload.reason == "changed my mind"'
cmd "$ORDER_URL" POST "/orders/$held/cancel" --name "a cancelled order cannot be cancelled again" --status 409

# Out of stock: the zero-stock SKU is rejected.
soldout=$(curl -s -X POST "$ORDER_URL/orders" -H "Idempotency-Key: $key-soldout" -H 'Content-Type: application/json' -d '{"lines":[{"sku":"SKU-SOLDOUT","qty":1}]}' | jq -r '.orderId // empty')
if [ -n "$soldout" ] && wait_status "$soldout" Rejected; then echo "PASS  out-of-stock order is Rejected"; else echo "FAIL  sold-out order $soldout was not Rejected"; fail=1; fi
check_mail "$soldout" "could not be placed" "out-of-stock email was sent"
cmd "$ORDER_URL" POST /orders -H "Idempotency-Key: $key" -H "X-Customer-Id: flow-customer" -d '{"lines":[{"sku":"SKU-GADGET","qty":9}]}' --name "same key with a different request is rejected" --status 422 --jq '.error == "idempotency_key_reused"'
cmd "$QUERY_URL" GET "/orders/00000000-0000-4000-8000-000000000000" --name "unknown order is 404" --status 404

# Unreadable message: a command that can never be processed goes straight to the DLQ, untried, with its failure context.
unreadable_id="unreadable-$(date +%s%N)"
unreadable_body=$(jq -cn --arg id "$unreadable_id" '{messageId: $id, schemaVersion: 1, type: "ShipStock"}')
published=$(jq -cn --arg p "$unreadable_body" '{properties: {delivery_mode: 2, content_type: "application/json"}, routing_key: "inventory.reserve", payload_encoding: "string", payload: $p}' \
  | curl -s -u guest:guest -X POST "$RABBIT_API/exchanges/$RABBIT_VHOST/commands/publish" -H 'Content-Type: application/json' -d @- | jq -r '.routed // empty')
if [ "$published" = true ]; then echo "PASS  unreadable command published to the commands exchange"; else echo "FAIL  unreadable command was not routed"; fail=1; fi
dead=""
for _ in $(seq 1 40); do
  dead=$(curl -s -u guest:guest -X POST "$RABBIT_API/queues/$RABBIT_VHOST/inventory.commands.dlq/get" -H 'Content-Type: application/json' \
    -d '{"count":100,"ackmode":"ack_requeue_true","encoding":"auto"}' | jq -c --arg id "$unreadable_id" '[.[] | select(.payload | contains($id))][0] // empty')
  [ -n "$dead" ] && break
  sleep 0.25
done
if [ -n "$dead" ] && jq -e '.properties.headers["x-attempt"] == 1 and .properties.headers["x-failed-service"] == "inventory-service" and (.properties.headers["x-failure-reason"] | startswith("unknown message type")) and (.properties.headers["x-failed-at"] != null)' <<<"$dead" >/dev/null; then
  echo "PASS  unreadable command went straight to the DLQ with its failure reason, time, service and attempt count"
else echo "FAIL  unreadable command did not reach inventory.commands.dlq as expected: $dead"; fail=1; fi

exit $fail
