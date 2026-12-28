---
status: accepted
---

# NestJS (Express adapter) for the HTTP layer of every service

Every service's HTTP layer moved from Fastify to NestJS on its default Express adapter (#28, done in #29 to #37), to standardise on modules, controllers, dependency injection and one set of module boundaries. Only the HTTP and composition layer changed: `packages/contracts`, messaging, outbox, streams, the saga, database schemas, API behaviour and the OpenAPI catalogue stayed as they were. The decisions below were proposed before the migration and amended in place where the code went another way, each marked *(Amended)*, before the ADR was accepted. The plan, inventory and compatibility matrix are in `docs/design/nestjs-migration.md`.

## Decisions and why

- **Thin Nest layer, workers stay plain.** Each service has an `AppModule` with `useValue` providers around what it uses. The consumers, relays and BullMQ workers are not rewritten as Nest providers: that would touch the messaging and saga code this decision keeps out of scope.
- **`main.ts` starts the runtime; Nest only stops it.** *(Amended during the migration; proposed: `useFactory` providers with the runtime started in `onModuleInit`.)* `main.ts` creates the pool, runs migrations and starts the runtime before Nest, as it did under Fastify, then passes what it started to `buildApp` as one optional `runtime` option, registered whole under one `RUNTIME` token (inventory-service and payment-service, migrated first, still register one token per part; #50). Route dependencies (use cases, pool, projectors, ops) are separate options, so tests pass fakes and leave `runtime` out, and the app never closes what a test opened. Starting in `onModuleInit` would have moved startup failures and their ordering into Nest for no gain. *(Runtime tokens superseded by ADR 0007: each service's `shutdown.ts` closes over `runtime`, so no token is registered.)*
- **Shutdown keeps the order it had.** Work that stopped before HTTP closed stops in `onModuleDestroy`; the pool and Redis close in `onApplicationShutdown`, which Nest runs after the HTTP server has closed. ops-api, which closed HTTP first, does all its cleanup in `onApplicationShutdown`. `main.ts` calls `enableShutdownHooks(['SIGTERM', 'SIGINT'], { useProcessExit: true })`, so a clean stop exits 0, not 143. A shutdown step that throws is logged and the rest still run, and the process exits 0, where Fastify's unhandled rejection exited non-zero; whether that should be 1 is open (#50). Each app's `lifecycle.test.ts` pins the order; `scripts/sigterm-check.sh` checks that the real process exits 0 and releases its port. *(Exit code superseded by ADR 0007: a failed step now exits 1.)*
- **Explicit `@Inject(SYMBOL)` tokens.** `tsx` and Vitest do not emit `design:paramtypes`, so injection by class type would silently inject `undefined`. Explicit tokens keep the current toolchain (no swc, no `nest build`) at the cost of verbosity. This needs `experimentalDecorators` in the root `tsconfig.json`; `emitDecoratorMetadata` is not needed. A spike confirmed Nest 12 boots under `tsx` and Vitest this way.
- **Zod stays the validator.** A `ZodValidationPipe` plus exception filters reproduce the error bodies Fastify gave. Where a route's checks have an order that decides which error a request with two faults gets, the handler calls the pipe itself in that order, because parameter pipes all run before the handler. `class-validator`, `class-transformer` and `nestjs-zod` are rejected: they would change error shapes or add dependencies, and `packages/contracts` must remain the one source of truth.
- **Fastify's response behaviour is the contract.** Nest's defaults differ (for example the 404 body reads `Cannot GET /x`, not `Route GET:/x not found`). Fastify's responses were pinned with characterization tests (`http-parity.test.ts` in each app) before any service moved, and every service was made to match them. `packages/http` therefore reproduces Fastify's body parsing (415, 413, `text/plain` as a string, its `FST_ERR_CTP_*` errors; order-service's lenient JSON), its 404 body, strict and case-sensitive routing, and no `X-Powered-By`. Path parameters are written `{:id}`, so an empty segment reaches the route and gets its 400, as it did under Fastify. Gate G2 settled every row of plan section 3.3 as exact parity; the only accepted difference is Swagger UI's internal asset paths under `/docs`.
- **Tests drive the app through light-my-request.** *(Amended; proposed: Supertest.)* `createTestApp` in `packages/testing` gives the same `inject` call Fastify had, through the same library, so existing assertions stayed unchanged. Supertest sets its own `Content-Type` on string bodies, which would have changed what the parity tests send.
- **Route documentation is checked through Nest metadata** (the controllers in `ModulesContainer`, with `PATH_METADATA` and `METHOD_METADATA`), not by reading Express's router stack.

## Considered options

- Express alone: a smaller change, but no shared module or DI structure, which is the point of the migration.
- Next.js Route Handlers: rejected; services are long-running processes with consumers and relays, and Route Handlers are not.
- Rewriting workers as `@nestjs/bullmq` and microservice transports: rejected as unrelated architectural change.
- Build-tool change (swc, `nest build`) to get metadata-based injection: rejected for now; revisit if the `@Inject` boilerplate becomes a burden.

## Consequences

- Hard to reverse now that all six services have moved: the controllers and modules are Nest-shaped. That is why it was done service by service, with Fastify removed only in the last PR (#37).
- Fastify's request-handling quirks that clients could depend on are now an explicit, tested contract rather than framework behaviour.
