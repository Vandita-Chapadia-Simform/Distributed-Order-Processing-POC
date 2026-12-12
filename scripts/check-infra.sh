#!/usr/bin/env bash
# Verifies each service database is reachable only with its own role.
set -euo pipefail
C="docker compose -f infra/docker-compose.yml exec -T"
roles=(orders payments inventory notifications projections)
users=(orders_svc payments_svc inventory_svc notifications_svc projector_svc)
fail=0
for i in "${!roles[@]}"; do
  for j in "${!users[@]}"; do
    out=$($C -e PGPASSWORD="${users[$j]}" postgres psql -h localhost -U "${users[$j]}" -d "${roles[$i]}" -tAc 'select 1' 2>&1 || true)
    if [ "$i" = "$j" ]; then
      [ "$(echo "$out" | tr -d '[:space:]')" = "1" ] || { echo "FAIL: ${users[$j]} cannot reach ${roles[$i]}: $out"; fail=1; }
    else
      echo "$out" | grep -q "permission denied" || { echo "FAIL: ${users[$j]} reached ${roles[$i]}"; fail=1; }
    fi
  done
done
[ $fail = 0 ] && echo "OK: every database is reachable only by its own role"
exit $fail
