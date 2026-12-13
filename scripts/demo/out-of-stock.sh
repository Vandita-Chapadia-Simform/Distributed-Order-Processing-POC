#!/usr/bin/env bash
# Scenario: the item is sold out. The order is rejected before any payment is attempted.
. "$(dirname "$0")/lib.sh"; require_stack

say "Place an order for SKU-SOLDOUT, which is seeded with no stock"
id=$(place success SKU-SOLDOUT 1); [ -n "$id" ] || { echo "could not place the order"; exit 1; }
echo "order $id"

say "Wait for it to be rejected"
wait_status "$id" Rejected 60 && pass "the order is Rejected" || bad "the order never reached Rejected (it is $(status_of "$id"))"

say "Its history: no stock reserved, no payment"
show_timeline "$id"
expect_history "$id" "OrderPlaced,OrderRejected" "it was rejected without reserving stock or charging anything"
missing=$(curl -s "$QUERY_URL/orders/$id/timeline" | jq -r '.entries[] | select(.type == "OrderRejected") | .payload.missingLines[0].sku')
[ "$missing" = SKU-SOLDOUT ] && pass "the record names what was missing: $missing" || bad "unexpected missing line: $missing"
finish
