#!/usr/bin/env bash
# Scenario: the payment is declined. The reserved stock is released and the order ends as PaymentFailed.
. "$(dirname "$0")/lib.sh"; require_stack

say "Place an order whose payment will be declined (simulate: decline)"
id=$(place decline SKU-WIDGET 1); [ -n "$id" ] || { echo "could not place the order"; exit 1; }
echo "order $id"

say "Wait for it to end"
wait_status "$id" PaymentFailed 60 && pass "the order is PaymentFailed" || bad "the order never reached PaymentFailed (it is $(status_of "$id"))"

say "Its history: stock reserved, payment declined, stock released"
show_timeline "$id"
expect_history "$id" "OrderPlaced,StockReserved,PaymentFailed,StockReleased" "the stock was released after the decline"
reason=$(curl -s "$QUERY_URL/orders/$id/timeline" | jq -r '.entries[] | select(.type == "PaymentFailed") | .payload.reason')
[ "$reason" = card_declined ] && pass "the reason is on the record: $reason" || bad "unexpected reason: $reason"
finish
