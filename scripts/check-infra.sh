#!/usr/bin/env bash
# Verifies each service database is reachable only with its own role.
# Connects via the service hostname (not loopback) so password authentication applies.
set -euo pipefail
cd "$(dirname "$0")/.."
C="${DOCKER:-docker} compose -f infra/docker-compose.yml exec -T"
dbs=(orders payments inventory notifications projections)
users=(orders_svc payments_svc inventory_svc notifications_svc projector_svc)
fail=0
for i in "${!dbs[@]}"; do
  for j in "${!users[@]}"; do
    out=$($C -e PGPASSWORD="${users[$j]}" postgres psql -h postgres -U "${users[$j]}" -d "${dbs[$i]}" -tAc 'select 1' 2>&1 || true)
    if [ "$i" = "$j" ]; then
      [ "$(echo "$out" | tr -d '[:space:]')" = "1" ] || { echo "FAIL: ${users[$j]} cannot reach ${dbs[$i]}: $out"; fail=1; }
    else
      echo "$out" | grep -q "permission denied" || { echo "FAIL: ${users[$j]} reached ${dbs[$i]}"; fail=1; }
    fi
  done
done
[ $fail = 0 ] && echo "OK: every database is reachable only by its own role"
exit $fail
