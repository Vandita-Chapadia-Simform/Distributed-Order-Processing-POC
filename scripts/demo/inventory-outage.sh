#!/usr/bin/env bash
# Scenario: inventory-service is down. An order whose stock is never reserved expires at the Reservation deadline and the
# customer is told; one cancelled meanwhile ends Cancelled. Once the service is back it reserves stock for both, too
# late, and that stock is released.
# Takes RESERVATION_DEADLINE_MS (default 60 s); start the stack with a shorter one to hurry: RESERVATION_DEADLINE_MS=15000
# Stops and starts inventory-service with Docker Compose. Override INVENTORY_STOP / INVENTORY_START to use something else.
# Env: those of lib.sh, INVENTORY_URL, WAIT_SECONDS (how long to wait for the deadline, default 90).
set -uo pipefail
. "$(dirname "$0")/lib.sh"; require_stack
INVENTORY_URL=${INVENTORY_URL:-http://localhost:3003}
INVENTORY_STOP=${INVENTORY_STOP:-docker compose -f infra/docker-compose.yml --profile apps stop inventory-service}
INVENTORY_START=${INVENTORY_START:-docker compose -f infra/docker-compose.yml --profile apps start inventory-service}
WAIT_SECONDS=${WAIT_SECONDS:-90}
SKU=SKU-WIDGET

inventory_up() { curl -fsS -m 2 "$INVENTORY_URL/health" >/dev/null 2>&1; }
available() { curl -s "$INVENTORY_URL/stock/$SKU" | jq -r '.available // empty'; }
reservation_of() { curl -s "$INVENTORY_URL/orders/$1/reservation" | jq -r '.status // empty'; }
emails_of() { curl -s "$MAILPIT_URL/api/v1/search?query=$1" | jq '[.messages[]?] | length' 2>/dev/null || echo 0; }

# until_is <seconds> <expected> <command...>: wait until the command prints what is expected
until_is() {
  local end=$((SECONDS + $1)) want=$2; shift 2
  while [ $SECONDS -lt $end ]; do [ "$("$@")" = "$want" ] && return 0; sleep 0.25; done
  return 1
}

inventory_up || { echo "inventory-service is not up at $INVENTORY_URL. Start it with: $INVENTORY_START"; exit 1; }
stopped=0
# A failed run must leave the service running, as it found it.
cleanup() {
  [ $stopped = 1 ] || return
  echo "(starting inventory-service again)"
  $INVENTORY_START >/dev/null 2>&1 || echo "could not start it, so it is still down. Run: $INVENTORY_START"
}
trap cleanup EXIT

before=$(available); [ -n "$before" ] || { echo "could not read the stock of $SKU"; exit 1; }
echo "$SKU: $before available"
[ "$before" -ge 2 ] || { echo "the scenario reserves 2 $SKU; there are not enough left"; exit 1; }

say "Stop inventory-service"
stopped=1 # before the command: a stop that fails halfway must be undone too
$INVENTORY_STOP >/dev/null 2>&1 || { echo "could not stop inventory-service with: $INVENTORY_STOP"; exit 1; }
if inventory_up; then bad "inventory-service still answers"; finish; else pass "the service is down"; fi

say "Place two orders, and cancel the second: neither can get an answer about its stock"
waiting=$(place success $SKU 1); cancelled=$(place success $SKU 1)
[ -n "$waiting" ] && [ -n "$cancelled" ] || { echo "could not place the orders"; exit 1; }
echo "orders $waiting and $cancelled"
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$ORDER_URL/orders/$cancelled/cancel" -H "X-Customer-Id: $CUSTOMER" -H 'Content-Type: application/json' -d '{"reason":"changed my mind"}')
[ "$code" = 202 ] && pass "the cancel was accepted (202)" || bad "the cancel answered $code"

say "Wait for the Reservation deadline"
if ! wait_status "$waiting" Expired "$WAIT_SECONDS"; then
  bad "the order is still $(status_of "$waiting") after ${WAIT_SECONDS} s"
  echo "If the stack runs with a longer RESERVATION_DEADLINE_MS, it is too long for a demo: start it with RESERVATION_DEADLINE_MS=15000, or raise WAIT_SECONDS."
  finish
fi
pass "the first order is Expired"
wait_status "$cancelled" Cancelled 10 && pass "the second order is Cancelled" || bad "the second order is $(status_of "$cancelled")"
for id in "$waiting" "$cancelled"; do
  until_is 30 1 emails_of "$id" && pass "its customer got an email" || bad "expected one email for $id, found $(emails_of "$id")"
done

say "Start inventory-service again: it reserves stock for both orders, too late"
$INVENTORY_START >/dev/null 2>&1 || { bad "could not start inventory-service with: $INVENTORY_START"; finish; }
for _ in $(seq 1 120); do inventory_up && break; sleep 0.5; done
inventory_up && stopped=0 || { bad "inventory-service did not come back"; finish; }

expired_history="OrderPlaced,ReservationTimedOut,OrderExpired,LateReservationIgnored,StockReleased"
cancelled_history="OrderPlaced,CancellationRequested,ReservationTimedOut,OrderCancelled,LateReservationIgnored,StockReleased"
until_is 30 "$expired_history" history_of "$waiting"; until_is 30 "$cancelled_history" history_of "$cancelled"
show_timeline "$waiting"
expect_history "$waiting" "$expired_history" "the Late reservation of the expired order was released"
show_timeline "$cancelled"
expect_history "$cancelled" "$cancelled_history" "so was that of the cancelled order"
[ "$(status_of "$waiting")" = Expired ] && [ "$(status_of "$cancelled")" = Cancelled ] && pass "neither order changed how it ended" || bad "the orders are $(status_of "$waiting") and $(status_of "$cancelled")"
[ "$(reservation_of "$waiting")" = released ] && [ "$(reservation_of "$cancelled")" = released ] && pass "inventory-service holds nothing for them" || bad "the reservations are $(reservation_of "$waiting") and $(reservation_of "$cancelled")"
until_is 10 "$before" available && pass "$before $SKU are available again, as before" || bad "$SKU has $(available) available, expected $before"
sleep 3 # a wrong second email would be sent by another service, so give it time to arrive
[ "$(emails_of "$waiting")" = 1 ] && [ "$(emails_of "$cancelled")" = 1 ] && pass "no second email was sent" || bad "found $(emails_of "$waiting") and $(emails_of "$cancelled") emails"
finish
