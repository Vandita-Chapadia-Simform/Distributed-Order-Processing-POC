#!/usr/bin/env bash
# Scenario: the mail provider is down. The order is not affected; the email job is retried with backoff and ends as a
# dead letter; once the provider is back an Operator replays it and the email arrives.
# Stops and starts Mailpit with Docker Compose. Override MAIL_STOP / MAIL_START to use something else.
. "$(dirname "$0")/lib.sh"; require_stack
curl -fsS -m 3 "$OPS_URL/health" >/dev/null 2>&1 || { echo "ops-api is not up at $OPS_URL"; exit 1; }
MAIL_STOP=${MAIL_STOP:-docker compose -f infra/docker-compose.yml stop mailpit}
MAIL_START=${MAIL_START:-docker compose -f infra/docker-compose.yml start mailpit}
OPERATOR=${OPERATOR:-demo-operator}

provider_up=1; jobid=""
# A failed run must leave things as it found them: the provider running, and no failed email job behind.
cleanup() {
  [ $provider_up = 1 ] || { echo "(starting the mail provider again)"; $MAIL_START >/dev/null 2>&1; provider_up=1; }
  [ -z "$jobid" ] || curl -s -o /dev/null -X DELETE "$OPS_URL/dead-letters/send-email/$jobid" -H "X-Operator-Id: $OPERATOR"
}
trap cleanup EXIT

say "Stop the mail provider"
$MAIL_STOP >/dev/null 2>&1 && provider_up=0 || { echo "could not stop the mail provider with: $MAIL_STOP"; exit 1; }
pass "the provider is down"

say "Place an order: it must complete without the provider"
id=$(place success SKU-WIDGET 1); [ -n "$id" ] || { echo "could not place the order"; exit 1; }
echo "order $id"
wait_status "$id" Confirmed 60 && pass "the order is Confirmed: a failing email never touches the order" || bad "the order never confirmed (it is $(status_of "$id"))"

say "Wait for the email job to give up: 5 attempts with exponential backoff, then it stays as a dead letter"
job=""
for _ in $(seq 1 360); do
  job=$(curl -s "$OPS_URL/dead-letters?queue=send-email" | jq -c --arg id "$id" '[.deadLetters[] | select(.payload.orderId == $id)][0] // empty'); [ -n "$job" ] && break; sleep 0.25
done
[ -n "$job" ] || { bad "no failed email job for the order"; finish; }
echo "$job" | jq '{id, routingKey, attempts, failureReason, failedService}'
jq -e '.attempts == 5 and .source == "bullmq"' <<<"$job" >/dev/null && pass "it was tried 5 times, then parked" || bad "unexpected job: $job"
jobid=$(jq -r .id <<<"$job")

say "Start the mail provider again, and replay the job as an Operator"
$MAIL_START >/dev/null 2>&1 && provider_up=1 || { bad "could not start the mail provider"; finish; }
for _ in $(seq 1 60); do curl -fsS -m 2 "$MAILPIT_URL/api/v1/info" >/dev/null 2>&1 && break; sleep 0.5; done # wait until it answers
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$OPS_URL/dead-letters/send-email/$jobid/replay" -H "X-Operator-Id: $OPERATOR")
[ "$code" = 200 ] && { pass "replayed through BullMQ (200)"; jobid=""; } || bad "replay answered $code"

say "The email arrives"
mails=0
for _ in $(seq 1 120); do
  mails=$(curl -s "$MAILPIT_URL/api/v1/search?query=$id" | jq '[.messages[]?] | length' 2>/dev/null || echo 0); [ "$mails" = 1 ] && break; sleep 0.5
done
[ "$mails" = 1 ] && pass "Mailpit holds the email for the order" || bad "expected one email for the order in Mailpit, found $mails"
left=$(curl -s "$OPS_URL/dead-letters?queue=send-email" | jq --arg id "$id" '[.deadLetters[] | select(.payload.orderId == $id)] | length')
[ "$left" = 0 ] && pass "nothing is left in the failed set" || bad "the job is still failed"
finish
