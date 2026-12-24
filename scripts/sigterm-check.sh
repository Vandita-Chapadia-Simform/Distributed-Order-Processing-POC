#!/usr/bin/env bash
# Graceful-shutdown check for one service (#28, docs/design/nestjs-migration.md section 2.4): run its real main.ts,
# wait for /health, send SIGTERM, then require exit code 0 and a released port.
#
#   scripts/sigterm-check.sh <service> [port]      e.g. scripts/sigterm-check.sh order-service
#
# Needs `pnpm infra:up` (Postgres on 5433, RabbitMQ with its management API on 15672, Redis). The service runs in
# isolation so it cannot touch a running stack: its own Postgres schema, a temporary RabbitMQ vhost and Redis logical
# database 9 (SIGTERM_REDIS_DB), which must be empty and is flushed afterwards. Everything is removed on exit.
set -uo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD

SERVICE=${1:?usage: scripts/sigterm-check.sh <service> [port]}
PORT=${2:-3990}
RDB=${SIGTERM_REDIS_DB:-9}
case "$SERVICE" in
  order-service)        DB=orders;        ROLE=orders_svc ;;
  inventory-service)    DB=inventory;     ROLE=inventory_svc ;;
  payment-service)      DB=payments;      ROLE=payments_svc ;;
  notification-service) DB=notifications; ROLE=notifications_svc ;;
  projector-service)    DB=projections;   ROLE=projector_svc ;;
  ops-api)              DB=;              ROLE= ;;
  *) echo "unknown service: $SERVICE" >&2; exit 2 ;;
esac

redis() { (cd "$ROOT/packages/testing" && node --input-type=module -e "import { Redis } from 'ioredis'; const r = new Redis('redis://localhost:6379/$RDB'); $1; r.disconnect();"); }
if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then echo "port $PORT is in use; pass another" >&2; exit 2; fi
KEYS=$(redis "console.log(await r.dbsize())") || { echo "Redis unreachable" >&2; exit 2; }
[ "$KEYS" = 0 ] || { echo "Redis database $RDB holds $KEYS keys; set SIGTERM_REDIS_DB to an empty one" >&2; exit 2; }

SCHEMA="sigterm_$(date +%s)_$$"
VHOST="sigterm-check-$$"
LOG=$(mktemp)
RMQ="http://guest:guest@localhost:15672/api"
cleanup() {
  curl -s -X DELETE "$RMQ/vhosts/$VHOST" >/dev/null
  redis "await r.flushdb()" >/dev/null
  [ -n "$DB" ] && PGPASSWORD=$ROLE psql -q -h localhost -p 5433 -U "$ROLE" -d "$DB" -c "DROP SCHEMA IF EXISTS $SCHEMA CASCADE" >/dev/null
  rm -f "$LOG"
}
trap cleanup EXIT

curl -sf -X PUT "$RMQ/vhosts/$VHOST" >/dev/null || { echo "RabbitMQ management API unreachable" >&2; exit 2; }
curl -sf -X PUT "$RMQ/permissions/$VHOST/guest" -H 'content-type: application/json' -d '{"configure":".*","write":".*","read":".*"}' >/dev/null
DATABASE_URL=
if [ -n "$DB" ]; then
  PGPASSWORD=$ROLE psql -q -h localhost -p 5433 -U "$ROLE" -d "$DB" -c "CREATE SCHEMA $SCHEMA" || exit 2
  DATABASE_URL="postgres://$ROLE:$ROLE@localhost:5433/$DB?options=-c%20search_path%3D$SCHEMA"
fi

cd "apps/$SERVICE"
env PORT="$PORT" HOST=127.0.0.1 ${DATABASE_URL:+DATABASE_URL="$DATABASE_URL"} \
  AMQP_URL="amqp://guest:guest@localhost:5672/$VHOST" REDIS_URL="redis://localhost:6379/$RDB" \
  node --import tsx src/main.ts >"$LOG" 2>&1 &
PID=$!

for _ in $(seq 1 60); do curl -sf "localhost:$PORT/health" >/dev/null && break; sleep 0.5; done
HEALTH=$(curl -s "localhost:$PORT/health")
kill -TERM "$PID" 2>/dev/null
wait "$PID"; CODE=$?
OPEN=$( (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null && echo yes || echo no)

echo "health: ${HEALTH:-<no answer>}"
echo "exit code: $CODE"
echo "port still open: $OPEN"
echo "--- service log"; cat "$LOG"
if [ -n "$HEALTH" ] && [ "$CODE" = 0 ] && [ "$OPEN" = no ]; then echo "OK: $SERVICE stopped cleanly on SIGTERM"; exit 0; fi
echo "FAIL: $SERVICE did not stop cleanly on SIGTERM"; exit 1
