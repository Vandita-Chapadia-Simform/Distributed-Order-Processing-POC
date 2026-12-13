#!/usr/bin/env bash
# Run every scenario in turn. mail-provider-down stops Mailpit, so it runs only with --with-mail.
# Run: ./scripts/demo/run-all.sh [--with-mail]
cd "$(dirname "$0")" || exit 1
scenarios=(decline out-of-stock timeout-late-refund cancel-after-paid poison-message)
[ "${1:-}" = "--with-mail" ] && scenarios+=(mail-provider-down)
failed=(); skipped=()
for s in "${scenarios[@]}"; do
  printf '\n############ %s ############\n' "$s"
  ./"$s".sh; code=$?
  if [ $code = 2 ]; then skipped+=("$s"); elif [ $code != 0 ]; then failed+=("$s"); fi # 2: the stack settings do not allow this scenario
done
echo
[ ${#skipped[@]} = 0 ] || echo "Skipped (see their hints): ${skipped[*]}"
if [ ${#failed[@]} = 0 ]; then echo "Every scenario that could run behaved as designed."; else echo "Failed: ${failed[*]}"; exit 1; fi
