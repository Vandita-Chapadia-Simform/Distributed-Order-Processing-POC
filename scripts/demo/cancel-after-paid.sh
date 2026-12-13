#!/usr/bin/env bash
# Scenario: the customer cancels after paying. The payment is refunded, then the stock (even committed) is released.
# The order is Paid for a moment only; hold it there to make the demo easy:
#   COMMIT_DELAY_MS=2000 pnpm up
. "$(dirname "$0")/lib.sh"; require_stack

say "Place an order that will be paid"
id=$(place success SKU-WIDGET 1); [ -n "$id" ] || { echo "could not place the order"; exit 1; }
echo "order $id"

say "Wait until it is Paid, then cancel it"
wait_status "$id" Paid 60 || { echo "the order never reached Paid (it is $(status_of "$id"))"; exit 1; }
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$ORDER_URL/orders/$id/cancel" -H "X-Customer-Id: $CUSTOMER" -H 'Content-Type: application/json' -d '{"reason":"changed my mind"}')
if [ "$code" = 409 ]; then
  echo "The order confirmed before the cancel landed (409). Hold it in Paid longer: COMMIT_DELAY_MS=2000 pnpm up"
  exit 2
fi
[ "$code" = 202 ] && pass "the cancel was accepted (202)" || bad "the cancel answered $code"

say "Wait for the compensations: the open commit finishes, then the refund, then the release"
wait_status "$id" Cancelled 60 && pass "the order is Cancelled" || bad "the order never reached Cancelled (it is $(status_of "$id"))"
show_timeline "$id"
expect_history "$id" "OrderPlaced,StockReserved,PaymentSucceeded,CancellationRequested,StockCommitted,PaymentRefunded,StockReleased,OrderCancelled" "the payment was refunded and the stock released, one at a time"
finish
