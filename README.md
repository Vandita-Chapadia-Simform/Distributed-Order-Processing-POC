# Distributed Order Processing POC

Asynchronous order processing across small services, demonstrating RabbitMQ, BullMQ, CQRS, Redis Streams and Event Sourcing. Design: `docs/design/design.md`; vocabulary: `CONTEXT.md`; decisions: `docs/adr/`.

## Tools and technology

| Area | What is used | For |
|---|---|---|
| Runtime and language | Node.js 22, TypeScript 6 (strict, run with `tsx`) | all services and packages |
| Monorepo | pnpm 10 workspaces (`apps/*`, `packages/*`, `e2e`) | one install, shared `@dop/*` packages |
| HTTP | NestJS 12 on Express with `@nestjs/swagger` (`packages/http`), moved from Fastify with the same responses ([ADR 0006](docs/adr/0006-nestjs-for-http-layer.md)) | the service APIs, OpenAPI 3.1 documents and Swagger UI |
| Validation and contracts | Zod 4 | request, response, event and message shapes in `packages/contracts`; the OpenAPI documents are generated from them |
| Event store and read models | PostgreSQL 17 with plain `pg` and SQL migrations | the event-sourced Order aggregate, outbox, inbox, projections; one database and role per service |
| Commands and replies | RabbitMQ 4 with `amqplib` | topic exchanges, TTL retry queues, dead letter queues |
| Domain event fan-out | Redis 7 Streams (AOF on) with `ioredis` | consumer groups for the projector, `analytics` and notifications; replayable, never trimmed |
| Background jobs | BullMQ 6 on Redis | `payment-deadline`, `reservation-deadline` and `send-email` jobs with attempts and backoff |
| Email | nodemailer, Mailpit (SMTP 1025, UI 8025) | the mock mail provider |
| Patterns | Event Sourcing, CQRS, transactional outbox, idempotent inbox, saga (orchestrated), retry and dead letter policy | see `docs/design/design.md` |
| Testing | Vitest 5, integration tests against the real Compose infrastructure, end-to-end tests over HTTP | see Checks and Demo |
| Quality | ESLint 10 with typescript-eslint, `tsc`, dependency-cruiser | `pnpm lint`, `pnpm typecheck`, `pnpm boundaries` |
| Containers and CI | Docker and Docker Compose (profile `apps`), GitHub Actions | `pnpm up`; the `check` and `compose` jobs |
| Scripting | bash, curl, jq | `scripts/` and `api-tests/`, the demo scenarios |
| Project workflow | GitHub Issues and the `gh` CLI, Claude Code skills, hooks and a QA subagent in `.claude/` | tickets, pull requests, guarded git and lint-on-edit |

## Run

Requires Node 22, pnpm and Docker.

```bash
pnpm install
pnpm up           # infra + services (Compose profile "apps"); waits until healthy
curl localhost:3001/health   # order-service (command side)
curl localhost:3002/health   # projector-service (query side)
curl localhost:3003/health   # inventory-service
curl localhost:3004/health   # payment-service (mock provider)
curl localhost:3005/health   # notification-service (emails through BullMQ to Mailpit)
curl localhost:3006/health   # ops-api (inspect, replay and discard dead letters)
./api-tests/order-flow.sh    # place orders, follow them to their end, find their emails in Mailpit
./api-tests/rebuild-flow.sh  # rebuild the read models from the Stream and check they come back the same
./api-tests/ops-flow.sh      # park a dead letter, replay it to the limit of 5, discard it, read the audit log
pnpm infra:down   # stop everything
```

## Services

| Service | Port | Role | Data |
|---|---|---|---|
| `order-service` | 3001 | Command side: places and cancels orders (event-sourced Order aggregate), runs the saga | `orders` (event store, outbox) |
| `projector-service` | 3002 | Query side: builds the order summary and timeline from the Redis Stream | `projections` |
| `inventory-service` | 3003 | Reserves, commits and releases stock from RabbitMQ commands | `inventory` |
| `payment-service` | 3004 | Mock payment provider (`simulate` modes) | `payments` |
| `notification-service` | 3005 | Emails through a BullMQ queue to Mailpit | `notifications` |
| `ops-api` | 3006 | Operator API for dead letters; no database | none (audit log in the `ops.audit` stream) |

Every service serves Swagger UI at `/docs` (for example `localhost:3001/docs`) and its OpenAPI 3.1 document at `/openapi.json`. The documents are built from the Zod schemas in `packages/contracts` by `packages/docs`; a test per service fails if a route is added without documenting it.

Shared code lives in `packages/`: `contracts` (schemas, events, glossary types), `config`, `db` (pool and SQL migrations), `outbox`, `messaging` (RabbitMQ topology, retry and DLQ consumer, inbox), `streams` (Redis Streams), `docs` (OpenAPI) and `testing`.

## Demo

One command starts everything (Docker required): `pnpm up` builds the services and starts them with the infrastructure, waiting until each is healthy. `pnpm infra:down` stops it. Every scenario can then be reproduced with a script that narrates what it does, prints the order's history and checks the outcome:

| Script (`scripts/demo/`) | What it shows |
|---|---|
| `decline.sh` | the payment is declined: stock released, order `PaymentFailed` |
| `out-of-stock.sh` | `SKU-SOLDOUT` is rejected before any payment |
| `timeout-late-refund.sh` | the provider answers after the deadline: order `Expired`, late payment refunded |
| `cancel-after-paid.sh` | cancel after payment: refund, then release of the committed stock |
| `mail-provider-down.sh` | Mailpit stopped: the order still confirms, the email job ends as a dead letter, then an Operator replays it (stops and starts Mailpit with Docker Compose) |
| `inventory-outage.sh` | inventory-service stopped: one order expires and one cancelled meanwhile ends `Cancelled`, each with an email; once it is back, the stock it reserves too late is released (stops and starts inventory-service with Docker Compose) |
| `poison-message.sh` | an unreadable command goes straight to the DLQ; an Operator finds it in ops-api and discards it |

`./scripts/demo/run-all.sh` runs them in turn (`--with-mail` adds the mail scenario, `--with-inventory` the inventory outage). These settings make the demo quick and the cancel easy; they are environment variables of `pnpm up`:

```bash
RESERVATION_DEADLINE_MS=15000 PAYMENT_DEADLINE_MS=6000 TIMEOUT_REPLY_MS=12000 COMMIT_DELAY_MS=2000 pnpm up
```

Do not set `RESERVATION_DEADLINE_MS` much shorter: inventory-service handles one command at a time and `COMMIT_DELAY_MS` holds each commit, so a healthy order could expire while it waits its turn. Where Docker needs `sudo`, tell the two scenarios that stop a container how, for example `INVENTORY_STOP='sudo docker compose -f infra/docker-compose.yml --profile apps stop inventory-service'` and `INVENTORY_START` likewise.

`COMMIT_DELAY_MS` holds each stock commit for that long, so an order stays `Paid` for a moment (a demo lever, 0 by default); without it `cancel-after-paid.sh` still works most of the time but is a race, and exits 2 with a hint when the order confirmed first. The payment deadline must be shorter than the provider's late reply (`PAYMENT_DEADLINE_MS` < `TIMEOUT_REPLY_MS`), which is already so by default (30 and 45 seconds).

The same scenarios run as tests: `pnpm test:e2e` drives the running stack over HTTP and checks the happy path, payment decline, out of stock, timeout with late refund and cancel after paid. They are deterministic because the outcome is chosen, not hoped for: `simulate` picks how the charge ends and the seeded SKUs pick the stock. Set `ORDER_URL` and `QUERY_URL` to point at another stack.

Inner loop: `pnpm infra:up` for infrastructure only, then run a service with `DATABASE_URL` and `REDIS_URL` set (see `infra/docker-compose.yml` for the values), for example `pnpm --filter @dop/order-service dev`.

| Infra | Address |
|---|---|
| Postgres | localhost:5433 (a database and role per service, see `infra/postgres/init.sql`) |
| RabbitMQ | localhost:5672, management UI localhost:15672 (guest/guest); retry delays via `RETRY_DELAYS_MS` (default `2000,10000,30000`) |
| Redis (AOF on) | localhost:6379; a Stream consumer on one event for longer than `STREAM_STUCK_AFTER_MS` (default 30000) turns `/health` to 503 on projector-service or notification-service until it succeeds |
| Mailpit | SMTP localhost:1025, UI localhost:8025 |

Order requests choose how the mock payment provider behaves with `simulate`: `success`, `decline`, or `flaky` (fails transiently `FLAKY_FAILURES` times, default 2, then succeeds through the retry tiers). A `decline` order releases its stock and ends as `PaymentFailed` (it shows `ReleasingStock` until the release is confirmed); `hang` never answers and `timeout` succeeds after `TIMEOUT_REPLY_MS` (default 45 seconds, payment-service). If a payment has not answered within `PAYMENT_DEADLINE_MS` (default 30 seconds, order-service) the order shows `Expiring`, its stock is released and it ends `Expired`; a `timeout` payment that succeeds afterwards is recorded as a late payment and refunded, and the order stays `Expired`. The flaky order confirms after the first two retry tiers, about 12 seconds at the default delays. `FLAKY_FAILURES` may not exceed the number of tiers, and the retries of a flaky charge must finish within `PAYMENT_DEADLINE_MS` (the default tiers allow 2 failures in 12 seconds; 3 would take 42 seconds and the order would expire). Inventory seeds `SKU-WIDGET` (100), `SKU-GADGET` (50), `SKU-RARE` (3) and `SKU-SOLDOUT` (0).

If the stock reservation is not answered within `RESERVATION_DEADLINE_MS` (default 60 seconds from placement, order-service), for example because inventory-service is down, the order ends `Expired` at once, or `Cancelled` if it was cancelled meanwhile. Stock reserved after that is released and the order does not change. Time spent waiting in the queue counts, so a backlog longer than the deadline expires healthy orders; and just after an outage stock is held briefly for orders that have already ended. Orders placed before this was deployed have no such deadline.

`POST :3001/orders/:id/cancel` (optional body `{"reason": "..."}`) cancels an order in `Placed`, `StockReserved` or `Paid`: it shows `Cancelling` while the reply it was waiting for lands and the compensations run one at a time (refund, then release, including committed stock), then `Cancelled`. A confirmed or otherwise finished order answers `409`; if the order keeps changing under the request, it answers `503` with `Retry-After` and records nothing.

Dead letters: ops-api (3006, no database) is the operator's one API for the RabbitMQ `*.dlq` queues, the failed BullMQ jobs, and the Stream events a consumer cannot read (`orders.events.projector.dlq`, `orders.events.analytics.dlq`, `orders.events.notifications.dlq`). Every change needs the operator in `X-Operator-Id` and is recorded in the `ops.audit` stream.

```bash
curl localhost:3006/dead-letters                                   # id, routing key, attempts, reason, payload (?queue=<dlq or job queue>)
curl -X POST -H 'X-Operator-Id: ada' localhost:3006/dead-letters/inventory.commands.dlq/<id>/replay   # back to its original queue
curl -X POST -H 'X-Operator-Id: ada' localhost:3006/dead-letters/replay                                # replay all (?queue=...)
curl -X DELETE -H 'X-Operator-Id: ada' localhost:3006/dead-letters/<queue>/<id>                        # discard
curl localhost:3006/stats; curl localhost:3006/audit
```

A message or job is replayed at most 5 times (409 after that). A dead-lettered `ReleaseStock` or `RefundPayment` leaves its Order in a transient state; fix the cause, replay it, and the saga finishes. The release of a late reservation is the exception: its Order has already ended, and only the stock waits for the replay.

An event a Stream consumer cannot read blocks only its Order in that consumer: projector-service serves it with `stale: true` and counts it in `GET :3002/admin/read-models`, and notification-service holds its emails back. Fix the code and replay it, and the Order catches up. Discarding it freezes the Order in a read model until a rebuild; notification-service carries on with the later events. `ops-flow.sh` leaves one such event in the local Stream on each run, and it comes back as a Dead letter after a rebuild (`docker compose down -v` clears it, with all other local data).

Emails: when an order ends (`OrderConfirmed`, `OrderRejected`, `PaymentFailed`, `OrderExpired`, `OrderCancelled`) notification-service queues a BullMQ `send-email` job (job id = the event id, so a redelivered event adds at most one job and one email; a crash between sending and recording it can still resend) and a worker sends it over SMTP to Mailpit, UI at localhost:8025. The POC keeps no addresses: the recipient is the `X-Customer-Id` turned into `<customer>@customers.example.test`. Sending never affects the order. If the provider is down, a job is tried 5 times with exponential backoff (first delay `EMAIL_BACKOFF_MS`, default 1 second) and jitter, then stays in BullMQ's failed set; `docker compose -f infra/docker-compose.yml stop mailpit` to see it, `start mailpit` and retry the failed job (`POST localhost:3006/dead-letters/send-email/<job id>/replay` with an `X-Operator-Id` header, see Dead letters above) to deliver the email.

Read models: projector-service builds two from the `orders.events` Stream, each through its own consumer group: the order summary and timeline (`projector`) and per-customer totals (`analytics`, `GET :3002/customers/:id/stats`). `POST :3002/admin/read-models/summary/rebuild` (or `analytics`) empties one, rewinds its group to the start and replays all history; `GET :3002/admin/read-models` shows each group's `lag` and whether it is `caughtUp`. A gap in a stream's versions halts the read model: the log says `ALERT projector halted` and `/health` answers 503 until an Operator rebuilds. The Stream is never trimmed and Redis runs with AOF, so history survives a restart.

After placing an order: `GET :3002/orders/:id` (summary), `GET :3002/orders/:id/timeline` (every step with who and when), `GET :3001/admin/orders/:id/events` (raw event stream), `GET :3003/orders/:id/reservation`, `GET :3004/orders/:id/payments` and `GET :3005/orders/:id/emails` (what each service recorded for it). `GET :3003/stock` (or `/stock/:sku`) shows stock levels; `GET :3004/payments` and `GET :3005/emails` list the latest of each (`?status=`, `?limit=`). These are read-only: stock, payments and emails change only through commands and events.

A command or reply that fails is tried once, retried after each delay in `RETRY_DELAYS_MS`, then moved to `<queue>.dlq` with `x-failure-reason`, `x-failed-at`, `x-failed-service` and `x-attempt` headers. One that can never succeed (not JSON, wrong shape, unknown type, unsupported `schemaVersion`) goes to the DLQ at once, with `x-attempt` 1.

Changing `RETRY_DELAYS_MS` after the queues exist makes startup fail with `PRECONDITION_FAILED`: RabbitMQ will not redeclare a queue with a different TTL. Delete the `*.retry.*` queues (management UI) or recreate the broker volume first.

## Checks

```bash
pnpm lint && pnpm typecheck && pnpm boundaries && pnpm test
```

Integration tests run against the real Postgres and Redis from Compose (`pnpm infra:up`), each file in its own schema or stream. `pnpm test:unit` skips them. The end-to-end tests need the whole stack and run with `pnpm test:e2e`, not `pnpm test`. Override the URLs with `TEST_ORDERS_DATABASE_URL`, `TEST_PROJECTIONS_DATABASE_URL`, `TEST_INVENTORY_DATABASE_URL`, `TEST_PAYMENTS_DATABASE_URL`, `TEST_NOTIFICATIONS_DATABASE_URL`, `TEST_REDIS_URL`, `TEST_RABBIT_URL` and `TEST_MAILPIT_SMTP_HOST` / `TEST_MAILPIT_SMTP_PORT` / `TEST_MAILPIT_API_URL`. Tests use their own prefixed exchanges and queues.

```bash
./scripts/check-infra.sh   # each database reachable only by its own role (needs infra up)
./api-tests/order-flow.sh  # end to end against the running stack; ops-flow.sh covers ops-api
```

CI (`.github/workflows/ci.yml`) runs the four checks against Compose infrastructure (`check`), then builds and starts every service, health-checks ports 3001 to 3006 and runs both api-tests scripts (`compose`).

`pnpm boundaries` fails if one app imports another; share code through `packages/*`.
