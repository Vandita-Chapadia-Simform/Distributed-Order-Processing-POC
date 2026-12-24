# NestJS migration: Ralph progress

State shared by the Ralph loop iterations (`scripts/ralph/ralph.sh`). The plan is `docs/design/nestjs-migration.md`. The user fills in the issue numbers and checks the gates. The loop updates the status, branch and notes columns.

## Gates (the user checks these)

- [x] **G0 issues**: the nine GitHub issues for steps 0 to 8 exist and their numbers are filled in below (plan open item 3).
- [x] **G1 foundations**: plan open items 1 (`packages/http` or `packages/docs`) and 2 (shutdown-hook deviation) are decided and written under "Decisions".
- [x] **G2 parity**: the step 0 results are in, and every "to decide" row of plan section 3.3 is resolved and signed off under "Decisions".

## Steps

| Step | Issue | Gates | Status | Branch | Notes |
|---|---|---|---|---|---|
| 0 Characterization tests | #29 | G0 | done | 29-nestjs-characterization-tests | `apps/*/src/http-parity.test.ts` (in-process `buildApp` + `inject`, no Docker) and helpers in `@dop/testing` (`httpShape`, `jsonShape`, `routeNotFound`, `internalError`). Matrix 3.3 "Fastify today" filled in. |
| 1 Nest foundations | #30 | G0 G1 | done | 30-nestjs-foundations | `packages/http` (`createHttpApp`, `configureHttp`, `HttpErrorFilter`, `ReplyError`, `ZodValidationPipe`), Nest `setupDocs` and `undocumentedRoutes` in `@dop/docs`, `createTestApp` in `@dop/testing`. Proven by a throwaway module in `packages/http/src/http.test.ts`. G2 behaviour added after review began (`fastifyBody`, strict routing, OPTIONS 404). |
| 2 inventory-service | #31 | G0 G1 G2 | done | 31-nestjs-inventory-service | `AppModule.register`, `HealthController`, `tokens.ts`, `InventoryLifecycle` (runtime stops in `onModuleDestroy`, pool ends in `onApplicationShutdown`), `buildApp` async via `createHttpApp`. `main.ts` uses `enableShutdownHooks([...], { useProcessExit: true })`. Tests moved to `createTestApp` with assertions unchanged; new `lifecycle.test.ts` pins the shutdown order. Local SIGTERM check on an isolated schema and vhost: exit 0. Dockerfile copies `packages/http`. |
| 3 payment-service | #32 | G0 G1 G2 | done | 32-nestjs-payment-service | Same shape as step 2: `AppModule.register`, `HealthController`, `tokens.ts`, `PaymentLifecycle` (consumer, settler and relay stop in `onModuleDestroy`, pool ends in `onApplicationShutdown`), `buildApp({ serviceName, runtime? })` via `createHttpApp`. `main.ts` uses `enableShutdownHooks([...], { useProcessExit: true })`. Tests moved to `createTestApp` with assertions unchanged; `lifecycle.test.ts` pins the shutdown order. Local SIGTERM check on an isolated schema and vhost: exit 0. Dockerfile copies `packages/http` (offline install of its file list: 369 packages, `@dop/http` dependencies present). |
| 4 notification-service | #33 | G0 G1 G2 | done | 33-nestjs-notification-service | `AppModule.register`, `HealthController`, `tokens.ts`, `NotificationLifecycle`: notifier stops, BullMQ worker closes, queue closes (in that order, `onModuleDestroy`), then HTTP closes, then pool ends and both Redis connections disconnect (`onApplicationShutdown`). `buildApp({ serviceName, runtime? })`; the whole runtime is one `RUNTIME` provider, each part typed as a `Pick` of what shutdown calls, so test fakes need no casts. `main.ts` uses `enableShutdownHooks([...], { useProcessExit: true })`. Tests moved to `createTestApp` with assertions unchanged; `lifecycle.test.ts` pins all seven steps. Local SIGTERM check on an isolated schema and Redis logical DB: exit 0. Dockerfile copies `packages/http` (offline install: 379 packages). Also fixed the flaky `notification.int.test.ts` test (separate commit). |
| 5 projector-service | #34 | G0 G1 G2 | done | 34-nestjs-projector-service | Four thin controllers: `HealthController` (503 halted body through `ReplyError`), `ReadModelsController` (list; rebuild 202 via `@HttpCode`, 404 unknown, 409 in progress), `OrdersController` (`Retry-After: 1` set on the response before throwing the 404 `ReplyError`), `CustomersController`. Order and customer controllers are registered only with a `pool`, as Fastify registered those routes. `AppOptions` keeps `pool` and `projectors` for what the routes read, and adds `runtime` (one `RUNTIME` provider: projectors, pool, two Redis connections) for what the app closes, so tests that pass a real pool are not closed by `app.close()`. `ProjectorLifecycle` stops the projectors together (`Promise.all`), then HTTP closes, then pool and both Redis connections. Parity, docs and both integration suites moved to `createTestApp` with assertions unchanged. Local SIGTERM check (own schema, Redis DB 9): exit 0. |
| 6 ops-api | #35 | G0 G1 G2 | todo |  |  |
| 7 order-service | #36 | G0 G1 G2 | todo |  |  |
| 8 Cleanup | #37 | G0 G1 G2 | todo |  |  |

Status values: `todo`, `in-progress`, `done` (done means code-complete on the branch and awaiting review).

## Decisions

- 2026-12-20, open item 1: the shared Nest HTTP pieces (`ZodValidationPipe`, `HttpErrorFilter`, `configureHttp`) go in a new package, `packages/http`, used by all six services. `packages/docs` stays only about docs.
- 2026-12-20, open item 2: the shutdown-hook deviation is accepted. Background work stops in `onModuleDestroy`, before HTTP closes; the pool and Redis close in `onApplicationShutdown`; ops-api does all its cleanup in `onApplicationShutdown`.
- 2026-12-20, open item 3: the issues already exist. #28 is the parent, and #29 to #37 are steps 0 to 8.
- 2026-12-24, G2 (the user accepted exact Fastify parity for every open row of plan section 3.3):
  - Unsupported content types answer 415 with the literal code, and `text/plain` bodies reach the route as a string.
  - Paths are strict and case-sensitive (a mismatch is the unmatched-route 404).
  - OPTIONS answers 404.
  - JSON bodies are per service: `json: 'lenient'` for order-service (its parser), `'strict'` (Fastify's) elsewhere.
  - Error bodies keep Fastify's `FST_ERR_CTP_*` codes.
  Built into `packages/http` on the step 1 branch.
- 2026-12-24, step 1: `createTestApp` uses light-my-request (same semantics as Fastify's `inject`), not Supertest. README.md and CLAUDE.md list NestJS from step 1 on (rule `.claude/rules/docs.md`), not only from step 8.
- 2026-12-24, characterization test location (plan section 4): one `http-parity.test.ts` per app, in-process through `buildApp` and `inject`, plain `*.test.ts` so `pnpm test` runs it without Docker. Each later step swaps only the app builder for `createTestApp`; `e2e/` is not used for it.
- 2026-12-24, step 2 review: services keep starting the pool, migrations and runtime in `main.ts` before Nest, as today, and pass them to `buildApp` as one optional `runtime` option, registered with `useValue`. The lifecycle provider only stops them. This departs from ADR 0006 and plan section 3.1 (`useFactory` providers, runtime started in `onModuleInit`): moving startup into Nest would change startup order and is not needed for parity. One `runtime` option, not separately optional fields, so a half-configured app cannot drop its cleanup.
- 2026-12-24, step 2 review: `main.ts` uses `enableShutdownHooks(['SIGTERM', 'SIGINT'], { useProcessExit: true })` so a normal stop exits 0 (rule `.claude/rules/nestjs-http.md` updated). Nest catches a failing lifecycle hook, logs it and carries on, then exits 0. Before, a failing `stop()` crashed with exit 1 and skipped the remaining steps. Teardown now always finishes, and `createHttpApp` logs Nest's `error` and `fatal` (it was `logger: false`, which hid the failure). The exit code after a failed hook stays 0.

- 2026-12-24, step 4: no shared Nest helper in `packages/http` yet, although inventory, payment and notification now repeat `HealthController` and the outline of `AppModule.register`. Their lifecycles differ (2, 2 and 7 steps), and projector, ops-api and order-service have several controllers each, so a helper designed now would guess at its users. Revisit after step 7 (`/improve-codebase-architecture`), with all six services in view.
- 2026-12-24, step 4 review: from notification-service on, the runtime is registered whole under one `RUNTIME` token, and each part is typed as a `Pick` of what shutdown calls on it. Six per-part tokens (`NOTIFIER`, `EMAIL_WORKER`, ...) always travelled together, were used only by the lifecycle provider, and meant five edits to add a resource. Projector and order-service have as many parts. Inventory and payment keep their two per-part tokens; aligning them is left to the post-step-7 review. Rule `.claude/rules/nestjs-http.md` updated.
- 2026-12-24, step 5: a service whose routes read the same resources it closes (projector: `pool`, `projectors`) takes them twice in `buildApp`: as route dependencies (`pool`, `projectors`) and inside `runtime`, which only `main.ts` passes. Integration tests pass a real pool for reads and end it themselves; if `app.close()` ended it, their `afterAll` would fail. `lifecycle.test.ts` pins that an app built without `runtime` closes nothing.
- 2026-12-24, step 5 review: projector's route parameter schemas (`idParam`, `customerParam`, `nameParam`) stay local, as they were under Fastify, although `.claude/rules/contracts.md` wants shapes from `@dop/contracts`; order-service has its own `idParam` too. Moving them is a contracts change, not part of the migration: left for the post-step-7 review. Same for `rebuild.int.test.ts`'s `stats` helper, which builds an app per call and never closes it (inherited from Fastify; only the builder changed). The 503 halted body and the 202 and 409 rebuild bodies are now pinned by parity tests that were first run against the Fastify app on `main`.

## Needs the user

<!-- The loop lists checks it cannot run: e2e, api-tests, demos and shutdown checks on a rebuilt stack. -->

- Step 2: rebuild the stack (`pnpm up`) so the inventory image builds with Nest. Then run `./api-tests/order-flow.sh` (it drives inventory), `pnpm test:e2e`, and stop the container (`docker compose -f infra/docker-compose.yml stop inventory-service`), checking it exits 0.
- Step 3: rebuild the stack (`pnpm up`) so the payment image builds with Nest. Then run `./api-tests/order-flow.sh` (it drives payment), `pnpm test:e2e`, and stop the container (`docker compose -f infra/docker-compose.yml stop payment-service`), checking it exits 0.
- Step 4: rebuild the stack (`pnpm up`) so the notification image builds with Nest. Then run `./api-tests/order-flow.sh` (confirmation and cancellation emails reach Mailpit), `pnpm test:e2e`, and stop the container (`docker compose -f infra/docker-compose.yml stop notification-service`), checking it exits 0.
- Step 5: rebuild the stack (`pnpm up`) so the projector image builds with Nest. Then run `./api-tests/order-flow.sh` and `./api-tests/rebuild-flow.sh` (read routes, `Retry-After`, rebuild 202 and 409), `pnpm test:e2e`, and stop the container (`docker compose -f infra/docker-compose.yml stop projector-service`), checking it exits 0.

## Learnings

<!-- One line per non-obvious lesson, for later iterations. -->

- Nest's `enableShutdownHooks` re-sends the signal after `app.close()` (exit 143) unless given `{ useProcessExit: true }`, which exits 0 as the Fastify `main.ts` did.
- Each app's Dockerfile copies the `package.json` of every workspace package before `pnpm install --filter`. A migrated service needs `COPY packages/http/package.json packages/http/`, or the install quietly skips `@dop/http`'s dependencies (still exit 0).
- A local SIGTERM check must not share RabbitMQ or Postgres with a running `pnpm up` stack: its outbox relay would publish the stack's rows. Use a fresh vhost (management API on 15672) and a schema (`?options=-c%20search_path%3D<schema>`), then remove both.

- With `bodyParser: false`, body-parser leaves an empty JSON body `undefined`, so `parseJson` decides from the `Content-Type` header, not from `req.body`. Express builds its router during `NestFactory.create`, so routing settings go on the Express instance passed to `ExpressAdapter` (`createHttpApp`), not on the app afterwards. Express also answers HEAD with the first matching GET route, so a `@Head` route declared after a `GET :param` route is never reached.

- Each app's `buildApp` runs in-process with fake use cases, a fake `Pool` or a fake `Ops`, so HTTP parity can be checked without infrastructure. Compare raw `res.body` text (via `jsonShape`), not `res.json()`, so key order counts.
- 2026-12-24, step 3: `notification.int.test.ts` "a send-email job that cannot be read" is flaky (seen once in `pnpm test`: `sends` 30, expected 29; passes alone and on rerun). The test before it, "keeps consuming the Stream while mail is failing", waits only for order `b`'s email; order `a`'s retried email can land during the next test. Not a migration fault. Fixed on the step 4 branch: that test now waits for both emails.
- 2026-12-24, step 4: a local SIGTERM check of a service that reads Redis Streams or BullMQ must not use the stack's Redis DB 0, or its consumer group takes events from the running service. Point `REDIS_URL` at a spare logical DB (`redis://localhost:6379/9`), check it is empty first, and `FLUSHDB` it afterwards.
- 2026-12-24, step 5: a controller that needs only `Response` types (`Retry-After` through `@Res({ passthrough: true })`) needs `@types/express` in the app's devDependencies; `express` itself comes through `@dop/http`.
