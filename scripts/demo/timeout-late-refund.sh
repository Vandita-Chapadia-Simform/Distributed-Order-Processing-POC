#!/usr/bin/env bash
# Scenario: the payment provider answers too late. The order expires and releases its stock; the late payment is refunded.
# Takes PAYMENT_DEADLINE_MS plus the provider's TIMEOUT_REPLY_MS (default 30 s + 45 s); start the stack with shorter ones to hurry:
#   PAYMENT_DEADLINE_MS=6000 TIMEOUT_REPLY_MS=12000 pnpm up
. "$(dirname "$0")/lib.sh"; require_stack

say "Place an order whose payment answers after the deadline (simulate: timeout)"
id=$(place timeout SKU-WIDGET 1); [ -n "$id" ] || { echo "could not place the order"; exit 1; }
echo "order $id"

say "Wait for the payment deadline: the order expires and its stock is released"
wait_status "$id" Expired 120 && pass "the order is Expired" || bad "the order never expired (it is $(status_of "$id"))"

say "Wait for the provider's late answer: it is recorded and refunded"
for _ in $(seq 1 480); do [ "$(history_of "$id")" = "OrderPlaced,StockReserved,PaymentTimedOut,StockReleased,OrderExpired,LatePaymentIgnored,PaymentRefunded" ] && break; sleep 0.25; done
show_timeline "$id"
expect_history "$id" "OrderPlaced,StockReserved,PaymentTimedOut,StockReleased,OrderExpired,LatePaymentIgnored,PaymentRefunded" "the late payment was ignored for the order and refunded"
[ "$(status_of "$id")" = Expired ] && pass "the order is still Expired" || bad "the order is $(status_of "$id")"
finish
