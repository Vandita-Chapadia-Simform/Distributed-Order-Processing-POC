#!/usr/bin/env bash
# Run every scenario in turn. mail-provider-down stops Mailpit and inventory-outage stops inventory-service, so each runs
# only with its flag.
# Run: ./scripts/demo/run-all.sh [--with-mail] [--with-inventory]
set -uo pipefail
cd "$(dirname "$0")" || exit 1
scenarios=(decline out-of-stock timeout-late-refund cancel-after-paid poison-message)
for arg in "$@"; do
  case "$arg" in
    --with-mail) scenarios+=(mail-provider-down) ;;
    --with-inventory) scenarios+=(inventory-outage) ;;
    *) echo "unknown option: $arg (use --with-mail, --with-inventory)"; exit 1 ;;
  esac
done
failed=(); skipped=()
for s in "${scenarios[@]}"; do
  printf '\n############ %s ############\n' "$s"
  ./"$s".sh; code=$?
  if [ $code = 2 ]; then skipped+=("$s"); elif [ $code != 0 ]; then failed+=("$s"); fi # 2: the stack settings do not allow this scenario
done
echo
[ ${#skipped[@]} = 0 ] || echo "Skipped (see their hints): ${skipped[*]}"
if [ ${#failed[@]} = 0 ]; then echo "Every scenario that could run behaved as designed."; else echo "Failed: ${failed[*]}"; exit 1; fi
