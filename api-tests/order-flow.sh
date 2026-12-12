#!/usr/bin/env bash
# Place an order on order-service and read it back from projector-service.
# Run: ./api-tests/order-flow.sh   (stack must be up; ORDER_URL / QUERY_URL override the defaults)
cd "$(dirname "$0")/.." || exit 1
ORDER_URL=${ORDER_URL:-http://localhost:3001}
QUERY_URL=${QUERY_URL:-http://localhost:3002}
fail=0
cmd() { BASE_URL=$1 ./scripts/api.sh "${@:2}" || fail=1; }

key="flow-$(date +%s%N)"
body='{"lines":[{"sku":"SKU-WIDGET","qty":2},{"sku":"SKU-GADGET","qty":1}],"simulate":"decline"}'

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
cmd "$QUERY_URL" GET "/orders/$id" --name "summary is correct" --status 200 \
  --jq '.status == "Placed" and .customerId == "flow-customer" and .simulate == "decline" and .totalCents == 8997 and (.lines | length) == 2 and .version == 1'
cmd "$ORDER_URL" POST /orders -H "Idempotency-Key: $key" -H "X-Customer-Id: flow-customer" -d '{"lines":[{"sku":"SKU-GADGET","qty":9}]}' --name "same key with a different request is rejected" --status 422 --jq '.error == "idempotency_key_reused"'
cmd "$QUERY_URL" GET "/orders/00000000-0000-4000-8000-000000000000" --name "unknown order is 404" --status 404

exit $fail
