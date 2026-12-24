#!/usr/bin/env bash
# Graceful-shutdown check for one service: run its real main.ts, wait for /health, send SIGTERM, then require exit
# code 0 and a released port within SIGTERM_TIMEOUT seconds. The order of the shutdown steps is pinned by each app's
# lifecycle.test.ts; this checks that the real process stops cleanly.
#
#   scripts/sigterm-check.sh <service> [port]      e.g. scripts/sigterm-check.sh order-service
#
# Needs the infrastructure (`pnpm infra:up`) and node; nothing else on the host. The service runs in isolation so it
# cannot touch a running stack: its own Postgres schema, a temporary RabbitMQ vhost and a Redis logical database that
# must be empty and is flushed afterwards. Everything it creates is removed on exit.
#
# Environment (defaults are the ports `pnpm infra:up` publishes):
#   PG_URL           postgres://localhost:5433     service roles log in with their dev passwords (infra/postgres/init.sql)
#   AMQP_BASE_URL    amqp://guest:guest@localhost:5672
#   RABBITMQ_API     http://guest:guest@localhost:15672/api
#   REDIS_BASE_URL   redis://localhost:6379
#   SIGTERM_REDIS_DB 9
#   SIGTERM_TIMEOUT  30
set -uo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD

SERVICE=${1:?usage: scripts/sigterm-check.sh <service> [port]}
PORT=${2:-3990}
PG_URL=${PG_URL:-postgres://localhost:5433}
AMQP_BASE_URL=${AMQP_BASE_URL:-amqp://guest:guest@localhost:5672}
RABBITMQ_API=${RABBITMQ_API:-http://guest:guest@localhost:15672/api}
REDIS_URL="${REDIS_BASE_URL:-redis://localhost:6379}/${SIGTERM_REDIS_DB:-9}"
TIMEOUT=${SIGTERM_TIMEOUT:-30}
case "$SERVICE" in
  order-service)        DB=orders;        ROLE=orders_svc ;;
  inventory-service)    DB=inventory;     ROLE=inventory_svc ;;
  payment-service)      DB=payments;      ROLE=payments_svc ;;
  notification-service) DB=notifications; ROLE=notifications_svc ;;
  projector-service)    DB=projections;   ROLE=projector_svc ;;
  ops-api)              DB=;              ROLE= ;;
  *) echo "unknown service: $SERVICE" >&2; exit 2 ;;
esac
DB_URL="${PG_URL/:\/\//://$ROLE:$ROLE@}/$DB"
down() { echo "$1 is not reachable; start the infrastructure with: pnpm infra:up" >&2; exit 2; }

# Postgres and Redis through the workspace's own clients, so the host needs no psql or redis-cli.
sql() { (cd "$ROOT/packages/db" && node --input-type=module -e "import pg from 'pg'; const c = new pg.Client(process.argv[1]); await c.connect(); await c.query(process.argv[2]); await c.end();" "$DB_URL" "$1"); }
redis() { (cd "$ROOT/packages/testing" && node --input-type=module -e "import { Redis } from 'ioredis'; const r = new Redis(process.argv[1], { maxRetriesPerRequest: 1 }); $1; r.disconnect();" "$REDIS_URL"); }

if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then echo "port $PORT is in use; pass another" >&2; exit 2; fi
KEYS=$(redis "console.log(await r.dbsize())" 2>/dev/null) || down "Redis ($REDIS_URL)"
[ "$KEYS" = 0 ] || { echo "Redis database $REDIS_URL holds $KEYS keys; set SIGTERM_REDIS_DB to an empty one" >&2; exit 2; }

SCHEMA="sigterm_$(date +%s)_$$"
VHOST="sigterm-check-$$"
LOG=$(mktemp)
PID=
cleanup() {
  [ -n "$PID" ] && kill -KILL "$PID" 2>/dev/null
  curl -s -X DELETE "$RABBITMQ_API/vhosts/$VHOST" >/dev/null
  redis "await r.flushdb()" >/dev/null 2>&1
  [ -n "$DB" ] && sql "DROP SCHEMA IF EXISTS $SCHEMA CASCADE" >/dev/null 2>&1
  rm -f "$LOG"
}
trap cleanup EXIT

curl -sf -X PUT "$RABBITMQ_API/vhosts/$VHOST" >/dev/null || down "The RabbitMQ management API ($RABBITMQ_API)"
curl -sf -X PUT "$RABBITMQ_API/permissions/$VHOST/guest" -H 'content-type: application/json' -d '{"configure":".*","write":".*","read":".*"}' >/dev/null
DATABASE_URL=
if [ -n "$DB" ]; then
  sql "CREATE SCHEMA $SCHEMA" 2>/dev/null || down "Postgres ($PG_URL, database $DB as $ROLE)"
  DATABASE_URL="$DB_URL?options=-c%20search_path%3D$SCHEMA"
fi

cd "apps/$SERVICE"
env PORT="$PORT" HOST=127.0.0.1 ${DATABASE_URL:+DATABASE_URL="$DATABASE_URL"} \
  AMQP_URL="$AMQP_BASE_URL/$VHOST" REDIS_URL="$REDIS_URL" \
  node --import tsx src/main.ts >"$LOG" 2>&1 &
PID=$!

for _ in $(seq 1 60); do curl -sf "localhost:$PORT/health" >/dev/null && break; sleep 0.5; done
HEALTH=$(curl -s "localhost:$PORT/health")
kill -TERM "$PID" 2>/dev/null
# A service that hangs on shutdown fails the check instead of hanging it.
for _ in $(seq 1 "$((TIMEOUT * 2))"); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done
if kill -0 "$PID" 2>/dev/null; then CODE="still running after ${TIMEOUT}s"; else wait "$PID"; CODE=$?; PID=; fi
OPEN=$( (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null && echo yes || echo no)

echo "health: ${HEALTH:-<no answer within 30s>}"
echo "exit code: $CODE"
echo "port still open: $OPEN"
echo "--- service log"; cat "$LOG"
if [ -n "$HEALTH" ] && [ "$CODE" = 0 ] && [ "$OPEN" = no ]; then echo "OK: $SERVICE stopped cleanly on SIGTERM"; exit 0; fi
echo "FAIL: $SERVICE did not stop cleanly on SIGTERM"; exit 1
