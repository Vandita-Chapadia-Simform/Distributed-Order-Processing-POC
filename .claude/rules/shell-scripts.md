---
paths:
  - "scripts/**/*.sh"
  - "api-tests/**"
---

# Shell scripts

- **Starting a script.** Begin with `#!/usr/bin/env bash`, a comment giving usage and the environment variables it reads, and `set -uo pipefail` (or `set -euo pipefail` when every failure should abort the script). Resolve paths relative to the script so it runs from any directory.
- **API checks.** Make HTTP assertions through `scripts/api.sh METHOD PATH --status CODE --jq EXPR --name TEXT`, not raw `curl` calls.
- **Demo scenarios.** Scenarios in `scripts/demo/` source `lib.sh` and report with `say`, `pass` and `bad`. They end with exit code 1 if any check failed.
- **Configuration.** Read URLs from environment variables (`ORDER_URL`, `QUERY_URL`, `OPS_URL`, `BASE_URL`), defaulting to the ports `pnpm up` publishes. A script that needs the stack checks that it is up first, then prints how to start it.
- **Docker.** A command that needs `sudo docker` is shown to the user to run, because the agent cannot supply the password.
