---
status: accepted
---

# One shared service module, and a failed shutdown step exits 1

Every service builds its root module with `serviceModule` from `packages/http`, which provides the service name, `GET /health`, the route groups that exist only with their dependency, and a `ShutdownPlan` of named steps. On SIGTERM or SIGINT, `closeOnSignals` closes the app, runs every step, and exits 1 if any step failed, else 0. This supersedes the exit code in ADR 0006 ("Shutdown keeps the order it had"), where a failed step was logged and the process still exited 0. Follow-up to the migration, #50.

## Decisions and why

- **A failed shutdown step exits 1.** Under Fastify a step that threw went unhandled and the process exited non-zero. With Nest's `enableShutdownHooks` and `useProcessExit`, Nest collects hook results with `allSettled`, logs a rejection and then calls `process.exit(0)`, so an orchestrator saw a clean stop after a failed `pool.end()`. A non-zero exit is the only signal an orchestrator gets that cleanup failed. Nest decides the exit code after it has swallowed the error, so `closeOnSignals` replaces `enableShutdownHooks` instead of configuring it.
- **Every step runs, even after one fails.** Under Fastify, and in the per-service lifecycle classes that followed, a throw ended the rest of that sequence: a failed `pool.end()` left Redis connected. Running every step and reporting all failures closes what can be closed. Steps are named, so the log says which one failed.
- **Shutdown steps are data, run by one provider.** Each service's `shutdown.ts` returns `{ beforeHttp, afterHttp }` from its runtime; the shared `Shutdown` provider runs them from `onModuleDestroy` and `onApplicationShutdown`, which keeps the order in ADR 0006. That removed six lifecycle classes and every runtime token (`RUNTIME`, and inventory's and payment's per-part tokens): closures over `runtime` need no injection.
- **Route groups replace conditional registration.** A group `{ provide, useValue, controllers }` is registered only when `useValue` is defined, which keeps each route unmatched (404) without its dependency, as under Fastify, without an `if` per dependency in each `register`.
- **Route parameter and query schemas live in `@dop/contracts`** (`orderIdParamsSchema`, `customerIdParamsSchema`, `readModelParamsSchema`, `deadLettersQuerySchema`, `deadLetterParamsSchema`, `auditQuerySchema`), as `.claude/rules/contracts.md` asks. The error each route answers (`invalid_order_id`, `invalid_params` and so on) stays with the route.

## Considered options

- Keep exit 0 and record it: no code change, but a failed cleanup would keep looking like a clean stop.
- Set `process.exitCode` from each lifecycle hook: `useProcessExit` calls `process.exit(0)` explicitly, which overrides it.
- A shared base class for the lifecycles: still one class and one token set per service, and the "run every step" rule would live in each subclass.

## Consequences

- A service that cannot close its pool or Redis now stops with exit 1; with a restart policy of `on-failure` the orchestrator may restart it, which is the intended signal.
- `packages/http` now owns composition and shutdown as well as HTTP behaviour; a service's module is its route groups and its shutdown plan.
- The per-service `lifecycle.test.ts` became `shutdown.test.ts` with the same assertions; `packages/http/src/service.test.ts` covers the exit code and the run-every-step rule.
