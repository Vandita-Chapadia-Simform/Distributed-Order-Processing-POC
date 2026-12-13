#!/usr/bin/env bash
# Rebuild the read models from the Stream and check they come back the same; read the second read model.
# Run: ./api-tests/rebuild-flow.sh   (stack must be up; ORDER_URL / QUERY_URL override the defaults)
cd "$(dirname "$0")/.." || exit 1
ORDER_URL=${ORDER_URL:-http://localhost:3001}
QUERY_URL=${QUERY_URL:-http://localhost:3002}
fail=0
cmd() { BASE_URL=$1 ./scripts/api.sh "${@:2}" || fail=1; }
CUSTOMER=rebuild-$(date +%s)

# Poll the query side until a jq expression over GET <path> is true.
wait_for() { # path jq-expr [tries]
  for _ in $(seq 1 "${3:-80}"); do
    curl -s "$QUERY_URL$1" | jq -e "$2" >/dev/null 2>&1 && return 0
    sleep 0.25
  done
  return 1
}
# Both read models have read everything and acknowledged it.
wait_caught_up() { wait_for /admin/read-models '(.readModels | length) >= 2 and all(.readModels[]; .caughtUp)' "${1:-120}"; }

place() { # simulate -> order id
  curl -s -X POST "$ORDER_URL/orders" -H "Idempotency-Key: $CUSTOMER-$RANDOM-$RANDOM" -H "X-Customer-Id: $CUSTOMER" -H 'Content-Type: application/json' \
    -d "{\"lines\":[{\"sku\":\"SKU-WIDGET\",\"qty\":1}],\"simulate\":\"$1\"}" | jq -r .orderId
}

ok=$(place success); declined=$(place decline); soldout=$(curl -s -X POST "$ORDER_URL/orders" -H "Idempotency-Key: $CUSTOMER-$RANDOM" -H "X-Customer-Id: $CUSTOMER" -H 'Content-Type: application/json' -d '{"lines":[{"sku":"SKU-SOLDOUT","qty":1}]}' | jq -r .orderId)
wait_for "/orders/$ok" '.status == "Confirmed"' && echo "PASS  an order confirmed" || { echo "FAIL  order $ok never confirmed"; fail=1; }
wait_for "/orders/$declined" '.status == "PaymentFailed"' && echo "PASS  an order's payment failed" || { echo "FAIL  order $declined never failed"; fail=1; }
wait_for "/orders/$soldout" '.status == "Rejected"' && echo "PASS  an order was rejected" || { echo "FAIL  order $soldout never rejected"; fail=1; }
wait_caught_up && echo "PASS  both read models are caught up" || { echo "FAIL  read models never caught up"; fail=1; }

cmd "$QUERY_URL" GET /admin/read-models --name "both read models are listed, running" --status 200 \
  --jq '([.readModels[].name] | sort) == ["analytics","summary"] and all(.readModels[]; .state == "running")'
cmd "$QUERY_URL" GET "/customers/$CUSTOMER/stats" --name "the second read model counts the customer's 3 orders" --status 200 \
  --jq ".customerId == \"$CUSTOMER\" and .ordersPlaced == 3 and .totalPlacedCents > 0"

view() { for id in "$ok" "$declined" "$soldout"; do curl -s "$QUERY_URL/orders/$id"; curl -s "$QUERY_URL/orders/$id/timeline"; done | jq -cS .; }
before=$(view); stats_before=$(curl -s "$QUERY_URL/customers/$CUSTOMER/stats" | jq -cS .)

cmd "$QUERY_URL" POST /admin/read-models/nope/rebuild --name "an unknown read model is 404" --status 404
cmd "$QUERY_URL" POST /admin/read-models/summary/rebuild --name "rebuild the order read model" --status 202 --jq '.name == "summary" and .group == "projector" and .status == "rebuilding"'
wait_caught_up && echo "PASS  it caught up again from the start of the Stream" || { echo "FAIL  never caught up after the rebuild"; fail=1; }
if [ "$(view)" = "$before" ]; then echo "PASS  summaries and timelines equal what they were before"; else echo "FAIL  the rebuilt read model differs"; fail=1; fi

cmd "$QUERY_URL" POST /admin/read-models/analytics/rebuild --name "rebuild the second read model on its own" --status 202
wait_caught_up && echo "PASS  it caught up again" || { echo "FAIL  never caught up after the second rebuild"; fail=1; }
if [ "$(curl -s "$QUERY_URL/customers/$CUSTOMER/stats" | jq -cS .)" = "$stats_before" ]; then echo "PASS  the customer's totals equal what they were"; else echo "FAIL  customer stats differ after the rebuild"; fail=1; fi
if [ "$(view)" = "$before" ]; then echo "PASS  the other read model was not touched"; else echo "FAIL  the order read model changed"; fail=1; fi

cmd "$QUERY_URL" GET /health --name "the projector is healthy" --status 200 --jq '.status == "ok"'
exit $fail
