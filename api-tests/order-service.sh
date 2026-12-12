#!/usr/bin/env bash
# order-service API collection. Run: ./api-tests/order-service.sh (stack must be up)
cd "$(dirname "$0")/.." || exit 1
fail=0
run() { ./scripts/api.sh "$@" || fail=1; }

run GET /health --name "health is ok" --status 200 --jq '.status == "ok" and .service == "order-service"'
run GET /nope   --name "unknown route is 404" --status 404

exit $fail
