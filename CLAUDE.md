# Distributed Order Processing POC

Microservices order system (Node 22, TypeScript, pnpm workspaces, NestJS, Zod v4, plain `pg`) showing RabbitMQ, BullMQ, CQRS, Redis Streams and Event Sourcing, each for its own job. Run and layout: `README.md`; design: `docs/design/design.md`; vocabulary: `CONTEXT.md` (use its terms: Dead letter, Replay, Operator, Order history; avoid "poison", "admin", and "audit log" for an Order's history).

## Tools and technology

Node.js 22, TypeScript 6 (`tsx`), pnpm 10 workspaces (`apps/*`, `packages/*`, `e2e`). NestJS 12 on Express with `@nestjs/swagger` (shared setup in `packages/http`, tests through `createTestApp` and light-my-request), Zod 4. PostgreSQL 17 (plain `pg`, SQL migrations), RabbitMQ 4 (`amqplib`), Redis 7 Streams and BullMQ 6 (`ioredis`), nodemailer with Mailpit. Vitest 5 (integration tests on the real Compose infrastructure; `e2e/` over HTTP), ESLint 10 with typescript-eslint, dependency-cruiser. Docker Compose (profile `apps`), GitHub Actions (`check`, `compose`), `gh` CLI, bash with curl and jq for `scripts/` and `api-tests/`. Claude Code skills, hooks and the `qa-api-tester` agent live in `.claude/`.

## Commands

- `pnpm lint && pnpm typecheck && pnpm boundaries && pnpm test`: all four must exit 0.
- `pnpm test:unit` skips integration tests. Integration tests need `pnpm infra:up` (Postgres 5433, Redis, RabbitMQ, Mailpit); the agent cannot use Docker, so the user starts it.
- `pnpm up` builds and starts every service (Compose profile `apps`); ports 3001 order, 3002 projector, 3003 inventory, 3004 payment, 3005 notification, 3006 ops-api.
- `scripts/sigterm-check.sh <service>` runs one service's `main.ts` in isolation and checks it stops with exit 0 on SIGTERM (needs `pnpm infra:up` and node only).
- `pnpm test:e2e` drives a running stack over HTTP (`e2e/`); `scripts/demo/*.sh` are the demo scenarios (`run-all.sh [--with-mail] [--with-inventory]`). Both want `RESERVATION_DEADLINE_MS=15000 PAYMENT_DEADLINE_MS=6000 TIMEOUT_REPLY_MS=12000 COMMIT_DELAY_MS=2000 pnpm up`.
- `./api-tests/order-flow.sh`, `ops-flow.sh`, `rebuild-flow.sh`: end-to-end checks through `scripts/api.sh`.
- `scripts/ralph/ralph.sh [n]`: Ralph loop, one fresh headless iteration per slice of a plan; it carried out the NestJS migration. State and user gates are in `scripts/ralph/progress.md`. Path-scoped rules are in `.claude/rules/`.

## Architecture rules

- `apps/*` are services, `packages/*` shared code. Apps never import each other and packages never import apps (`pnpm boundaries`). Each service owns its database and role; no cross-service reads.
- Transports: RabbitMQ for commands and replies (retry tiers `<queue>.retry.1..3`, then `<queue>.dlq`), Redis Streams for domain events (`orders.events`), BullMQ for in-service jobs (`payment-deadline`, `reservation-deadline`, `send-email`). The outbox publishes atomically with the event store write; consumers are idempotent through an inbox.
- Request, response and event shapes are Zod schemas in `packages/contracts`. Every HTTP route must also be described in `packages/docs/src/catalogue.ts`; each app's `docs.test.ts` fails otherwise. `buildApp` calls `createHttpApp` from `packages/http`, then `setupDocs`.
- Unreadable messages throw `NonRetryableError` (RabbitMQ) or `UnrecoverableError` (BullMQ) and go straight to the DLQ; use `parseMessage` for incoming messages.
- Read models are rebuildable: a new read model is a new consumer group at `0` with its own checkpoint table (`ReadModel` in projector-service); a rebuild truncates its tables and resets the group. The Stream is never trimmed.
- ops-api has no database: an Operator's replays and discards are recorded in the Redis Stream `ops.audit`, with the operator from `X-Operator-Id`.

## Working here

- Integration tests use the real Compose infrastructure, one Postgres schema, Redis stream and prefixed RabbitMQ names per test file (`@dop/testing`). Write tests first at the existing seams.
- Commit messages and PR bodies end with the attribution lines the session gives. PRs close their issue (`Closes #n`); open them with the `create-pr` skill. Never merge PRs.
- `.claude/settings.json` hooks block destructive git commands and lint edited `.ts` files; do not work around them.

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues (via the `gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Default canonical labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.
