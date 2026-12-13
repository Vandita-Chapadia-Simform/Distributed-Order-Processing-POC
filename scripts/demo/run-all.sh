#!/usr/bin/env bash
# Run every scenario in turn. mail-provider-down stops Mailpit, so it runs only with --with-mail.
# Run: ./scripts/demo/run-all.sh [--with-mail]
cd "$(dirname "$0")" || exit 1
scenarios=(decline out-of-stock timeout-late-refund cancel-after-paid poison-message)
[ "${1:-}" = "--with-mail" ] && scenarios+=(mail-provider-down)
failed=()
for s in "${scenarios[@]}"; do
  printf '\n############ %s ############\n' "$s"
  ./"$s".sh || failed+=("$s")
done
echo
if [ ${#failed[@]} = 0 ]; then echo "All ${#scenarios[@]} scenarios behaved as designed."; else echo "Failed: ${failed[*]}"; exit 1; fi
