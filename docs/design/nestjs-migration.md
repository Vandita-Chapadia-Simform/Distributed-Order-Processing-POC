# Migrating the HTTP layer from Fastify to NestJS

Status: done. All six services moved (#31 to #36) and Fastify was removed (#37); this document is kept as the record of the analysis and the parity work. Decision record (accepted, with the changes made during the migration): `docs/adr/0006-nestjs-for-http-layer.md`. Decisions taken step by step: `scripts/ralph/progress.md`.

## 1. Goal and scope

Standardise every service on NestJS (default Express adapter): modules, controllers, providers, dependency injection, middleware.

**In scope:** the HTTP layer and service composition (`app.ts`, `main.ts`), `packages/docs`, the HTTP test helpers, tooling and docs that mention Fastify.

**Out of scope, must not change:** `packages/contracts`, `messaging`, `outbox`, `streams`, the saga and use-case code, database schemas, every route, method, status code, response body and error shape, the OpenAPI catalogue, business logic. Services stay headless long-running processes: RabbitMQ consumers, outbox relays, BullMQ workers and Redis Stream consumers keep running.

## 2. Findings

### 2.1 Fastify surface (all of it)

| Area | Where | Notes |
|---|---|---|
| App factories | `apps/*/src/app.ts` (6) | `buildApp(options)` returns a Fastify instance. Options carry use cases (order, ops, projector) so tests pass fakes. 667 lines total with `main.ts`. |
| Routes | order 4, projector 6, ops-api 7, inventory/payment/notification 1 each (`/health`) | Contract is listed in `packages/docs/src/catalogue.ts`. |
| Custom parser | `order-service/src/app.ts` | `application/json`: empty body becomes `{}`; bad JSON gives 400. Needed because cancel sends no body. |
| Custom headers | `projector-service/src/app.ts` | `Retry-After: 1` on 404 for orders and timelines not yet projected. |
| Docs | `packages/docs/src/index.ts` | `registerDocs` uses `onRoute` hook, `@fastify/swagger` (static mode), `@fastify/swagger-ui` at `/docs`; `/openapi.json`; `undocumentedRoutes`. |
| Dependencies | `fastify` in 6 app `package.json`s and `packages/docs`; `@fastify/swagger`, `@fastify/swagger-ui` in `packages/docs` | |
| Tests | `app.inject(...)`, 43 calls in 12 files | List in 5. `packages/docs/src/docs.test.ts` builds bare `Fastify()` instances. |
| Docs text | `README.md:11`, `CLAUDE.md:3,7`, `docs/design/design.md:18,450` | Tooling lists. |
| ESLint, dependency-cruiser, Dockerfiles, CI | none mention Fastify | Dependency-cruiser needs a check that Nest imports stay inside `apps/*` and `packages/docs`; no rule change expected. |

### 2.2 Spike (throwaway, outside the repo)

Nest 12.6.3 (`@nestjs/core`, `common`, `platform-express`, `testing`), TypeScript 6, Node 22:

- Boots under `tsx` and Vitest with `@Inject(SYMBOL)` and `useFactory` providers. Nest 12 is ESM-native, so top-level await in `main.ts` is fine.
- Requires `experimentalDecorators: true`; without it `tsx` fails on parameter decorators with a `TransformError`. `emitDecoratorMetadata` is not needed.
- `@types/supertest` needed for `pnpm typecheck`. `DiscoveryModule` must be imported to use `DiscoveryService`.
- `app.close()` ran `onModuleInit` and shutdown hooks correctly.
- Default 404 body is `{"message":"Cannot GET /nope","error":"Not Found","statusCode":404}` and the server sends `X-Powered-By: Express`. Both differ from Fastify.

### 2.3 Do clients depend on Fastify's default error responses?

No. `api-tests/`, `e2e/` and `scripts/demo/` assert on status codes (including 404 for `GET /nope`) and on explicit `error` codes the routes set (`operator_required`, `order_not_cancellable`, `idempotency_key_reused`, ...). None reads a framework-generated body. We preserve them anyway (see 3.3), at your request.

### 2.4 Shutdown order today (must be preserved)

| Service | Order |
|---|---|
| order, inventory, payment | runtime.stop, HTTP close, pool.end, (redis disconnect) |
| projector | projectors stop, HTTP close, pool.end, redis disconnect |
| notification | notifier.stop, worker.close, queue.close, HTTP close, pool.end, redis disconnect |
| ops-api | HTTP close, ops.close, rabbit.close, redis disconnect |

Nest's `app.close()` runs `onModuleDestroy`, then `beforeApplicationShutdown`, then closes the HTTP server, then runs `onApplicationShutdown`. So background work that stops before HTTP goes in `onModuleDestroy`, and resources that close after HTTP (pool, Redis) go in `onApplicationShutdown`. **This deviates from the instruction to stop the runtime in `onApplicationShutdown`**: doing so would stop the workers after the HTTP server, reversing today's order. ops-api is the reverse case (HTTP first), so there its cleanup is entirely in `onApplicationShutdown`.

## 3. Target design

### 3.1 Per-service structure

```
apps/<service>/src/
  main.ts            reflect-metadata, build config, NestFactory.create(AppModule), enableShutdownHooks, listen
  app.module.ts      AppModule.register(options): providers via useFactory/useValue, controllers, lifecycle provider
  tokens.ts          Symbol tokens (POOL, PLACE_ORDER, ...)
  *.controller.ts    thin controllers; one per route group
  lifecycle.ts       @Injectable with onModuleInit / onModuleDestroy / onApplicationShutdown
```

- `buildApp(options)` is kept as a function returning a Nest application, built through `Test.createTestingModule` style composition with the same options (use cases optional, fakes allowed), so tests keep their shape.
- Use cases (`createPlaceOrder`, ...) and runtimes (`startOrderRuntime`, ...) are not modified; providers wrap them.
- Controllers contain only parsing, header handling and the status mapping now in `app.ts`.

### 3.2 Shared pieces (`packages/docs`, `packages/testing`, a new HTTP helper location)

- `ZodValidationPipe`, `HttpErrorFilter` (reproduces Fastify error bodies), JSON body setup (empty body becomes `{}`, malformed JSON gives Fastify's 400), `disable('x-powered-by')`: one reusable `configureHttp(app)` function. The plan puts these in a new `packages/http`, used by all six services. It is the only new package, and it is open item 1 in section 8.
- `DocsModule` in `packages/docs`: `SwaggerModule.setup('docs', app, document, { jsonDocumentUrl: 'openapi.json' })` serving the existing catalogue document verbatim.
- `undocumentedRoutes(app, service)` for Nest: `DiscoveryService.getControllers()`, read `PATH_METADATA` and `METHOD_METADATA` from each handler (controller prefix + method path, `:id` to `{id}`), compare to `documentFor(service).paths`. Docs routes registered by Swagger are not controllers, so they never appear. Fastify's `registerDocs` and `undocumentedRoutes` stay until the last PR.
- Test helper in `@dop/testing`: `createTestApp(...)` returning an object with `inject({ method, url, headers, payload })` and the response as `{ statusCode, headers, body, json() }`. Existing assertions keep working.
- As built in step 1:
  - `createTestApp` uses light-my-request, the library behind Fastify's `inject`, on Nest's Express instance instead of Supertest. Supertest sets its own `Content-Type` on string bodies, and light-my-request sends exactly what Fastify's `inject` sent.
  - The Nest `undocumentedRoutes` reads `ModulesContainer`, the container `DiscoveryService` reads, so services need not import `DiscoveryModule`.
  - `createHttpApp(module)` creates the app with `bodyParser: false` and applies `configureHttp`.
  - `@nestjs/testing` and `supertest` are not added.
  - Gate G2 (2026-12-24) chose exact Fastify parity for every open row. `createHttpApp(module, { json })` builds the Express instance with strict, case-sensitive routing. `configureHttp` answers OPTIONS with 404 and reads bodies through `fastifyBody` (`packages/http/src/body.ts`).

### 3.3 Compatibility matrix

Parity means same status, same body including key order, same `Content-Type`. Incidental headers (`Date`, `ETag`, `Content-Length`, `X-Powered-By`) are excluded.

| Case | Fastify today | Nest default | Plan | Impact |
|---|---|---|---|---|
| Unmatched route | 404 `{"message":"Route GET:/x not found","error":"Not Found","statusCode":404}` | `Cannot GET /x` | `HttpErrorFilter` / not-found handling reproduces Fastify body | none expected |
| Unmatched method on a known path (OPTIONS included) | 404, same body as an unmatched route, e.g. `Route OPTIONS:/health not found` | 404, different body | `HttpErrorFilter`; OPTIONS answered 404 by `configureHttp` before Express can answer it | none |
| Malformed JSON | order-service (custom parser): 400 `{"statusCode":400,"error":"Bad Request","message":<V8 JSON.parse message>}`. projector and ops-api (Fastify's parser): 400 `{"statusCode":400,"code":"FST_ERR_CTP_INVALID_JSON_BODY","error":"Bad Request","message":"Body is not valid JSON but content-type is set to 'application/json'"}` | 400, Express body-parser body | `fastifyBody`: `json: 'lenient'` (order-service) or `'strict'` (the rest, `secure-json-parse` as Fastify uses it), same codes and messages | none (G2, 2026-12-24) |
| Empty JSON body | order-service: read as `{}`. projector and ops-api: 400 `{"statusCode":400,"code":"FST_ERR_CTP_EMPTY_JSON_BODY","error":"Bad Request","message":"Body cannot be empty when content-type is set to 'application/json'"}`. No body and no `Content-Type` reaches the route everywhere | body-parser `{}` for empty; `undefined` body on some paths | `fastifyBody`, per service as above | none (G2, 2026-12-24) |
| Unsupported content type | 415 `{"statusCode":415,"code":"FST_ERR_CTP_INVALID_MEDIA_TYPE","error":"Unsupported Media Type","message":"Unsupported Media Type"}` (e.g. form-urlencoded, XML). `text/plain` is accepted and the body reaches the route as a string | Nest accepts and ignores body | `fastifyBody` reproduces it: 415 with the literal code for any type but JSON and `text/plain`, and for a body with no `Content-Type`; 413 `FST_ERR_CTP_BODY_TOO_LARGE` over 1 MiB | none (G2, 2026-12-24) |
| Validation failure | `{ error: 'invalid_request', issues }`, 400 | n/a | `ZodValidationPipe` | none |
| Thrown error / 500 | 500 `{"statusCode":500,"error":"Internal Server Error","message":<the error's message>}` | Nest 500 body | filter | none |
| `X-Powered-By` | absent | `Express` | `disable('x-powered-by')` | none |
| `Retry-After` on projector 404 | set | n/a | `res.header` in controller | none |
| Empty path parameter (`/orders/`, `/dead-letters//1/replay`) | matches the route with the parameter `''`; the route's own validation answers 400 (`invalid_order_id`, `invalid_params`, ...) | Express needs one character or more: route-not-found 404 | Write parameters as `{:id}` (Express 5 optional group): the empty segment matches with the parameter missing, and the same Zod check answers the same 400. `/orders` and `/orders/x/` stay 404. Found in the step 6 review; projector fixed on the ops-api branch | none (fixed, 2026-12-24) |
| Trailing slash, case sensitivity, HEAD | Strict: a trailing slash or other case is the unmatched-route 404. HEAD on any GET route answers the GET's status and headers (`Retry-After` included) with an empty body | Express defaults (non-strict) | `createHttpApp` turns on Express `strict routing` and `case sensitive routing`; Express answers HEAD from the GET route | none (G2, 2026-12-24) |
| `/docs` UI paths and redirect | `@fastify/swagger-ui` | `SwaggerModule` | accept path equality for `/docs` and `/openapi.json`; asset paths may differ | UI-internal only |

The "Fastify today" column is pinned by the step 0 characterization tests, `apps/*/src/http-parity.test.ts` (every JSON response has `Content-Type: application/json; charset=utf-8`; a 204 has none). Gate G2 (2026-12-24) resolved every row marked "to decide" and the per-service parser differences as exact parity. Any new difference still needs sign-off before the affected service migrates.

## 4. Affected-file inventory

| Group | Files | Change |
|---|---|---|
| App factories and modules | `apps/*/src/app.ts` (6) | Replaced by `app.module.ts`, controllers, `tokens.ts`; `buildApp` kept as the test entry point |
| Boot | `apps/*/src/main.ts` (6) | `NestFactory`, `enableShutdownHooks`, lifecycle providers replace manual `process.on` handlers |
| Docs | `packages/docs/src/index.ts`, `docs.test.ts`, `package.json` | Add Nest docs module and `undocumentedRoutes`; remove Fastify variants in the last PR |
| Test helper | `packages/testing` | `createTestApp` with `inject`-compatible API |
| New | `packages/http` (confirm), characterization tests location (`e2e/` or `packages/http`) | Pipe, filters, `configureHttp` |
| Tests using `inject` | `ops-api/{ops.int,docs}.test.ts`, `projector-service/{projector.int,rebuild.int,docs}.test.ts`, `order-service/{api.int,app,docs}.test.ts`, `inventory-service/docs.test.ts`, `payment-service/docs.test.ts`, `notification-service/docs.test.ts`, `packages/docs/src/docs.test.ts` | Swap the app builder or helper; assertions unchanged |
| Config | root `tsconfig.json` (`experimentalDecorators`), root and app `package.json`s, `pnpm-lock.yaml` | Add `@nestjs/common|core|platform-express|swagger`, `reflect-metadata`, `rxjs`, `express`, `light-my-request` (step 1 replaced `@nestjs/testing`, `supertest` and `@types/supertest`, see 3.2); remove `fastify`, `@fastify/*` in the last PR |
| Tooling | `eslint.config.*`, `.dependency-cruiser.cjs` | Verify; add decorator-friendly settings if lint fails (`no-extraneous-class`, unused-param patterns) |
| Docs | `README.md:11`, `CLAUDE.md:3,7`, `docs/design/design.md:18,450`, ADR 0006 | Update the stack lines; ADR accepted |
| Untouched | `packages/{contracts,messaging,outbox,streams,db,config}`, runtimes, use cases, migrations, `e2e/` (except new tests), `api-tests/`, `scripts/` | none |

`CONTEXT.md` is not changed: Module, Controller and Provider are framework terms, not domain vocabulary.

## 5. Migration plan

Each step is one PR that closes its own issue and passes `pnpm lint && pnpm typecheck && pnpm boundaries && pnpm test` (plus `pnpm test:e2e` and `api-tests/` for services that have routes).

0. **Characterization tests.** Record Fastify's responses for the cases in 3.3 against the current stack. They are the parity oracle for every later PR. No production code changes.
1. **Nest foundations.** `experimentalDecorators`, dependencies, `packages/http` (pipe, filters, `configureHttp`), Nest docs module and `undocumentedRoutes` next to the Fastify ones, `createTestApp` helper. Proves it all against a throwaway test module, not a service.
2. **inventory-service** (one `/health` route; first real migration, validates lifecycle and shutdown order).
3. **payment-service.**
4. **notification-service** (adds the BullMQ worker and queue close ordering).
5. **projector-service** (six routes, `Retry-After`, 503 health, 409 rebuild conflict, multiple projectors).
6. **ops-api** (seven routes, operator header, shutdown order reversed).
7. **order-service** (custom JSON parser, idempotency key, 422/409 mapping, largest runtime).
8. **Cleanup.** Remove Fastify `registerDocs`, the Fastify branch of `undocumentedRoutes`, the Fastify dependencies, update `README.md`, `CLAUDE.md`, `design.md`, mark ADR 0006 accepted. Commit the SIGTERM check (`scripts/sigterm-check.sh`).

Per service, in order: write or adapt tests to the helper (red against the Nest app, green against Fastify), build module and controllers, run the characterization suite and `api-tests/<service>.sh`, verify graceful shutdown (SIGTERM stops workers before HTTP, process exits 0, nothing left running).

## 6. Testing plan

- **Characterization** (PR 0): parity oracle, run before and after each service.
- **Docs tests:** each app's `docs.test.ts` asserts the Nest route set equals the catalogue; a negative test registers an undocumented controller and expects failure.
- **Integration tests:** existing suites stay on the real Compose infrastructure; only the app construction changes.
- **E2E and demos:** `pnpm test:e2e`, `scripts/demo/run-all.sh` with the documented env, `api-tests/*.sh`, run by the user because the agent cannot use Docker.
- **Shutdown:** `shutdown.test.ts` per service (`lifecycle.test.ts` until #50) pins the order (workers first where applicable, then HTTP, then the pool and Redis; a departure from #28, which asked for no lifecycle unit tests, because a scripted run cannot see the order); `scripts/sigterm-check.sh <service>` checks that the real process exits 0 and releases its port. Originally: a scripted check that SIGTERM drains workers first (where applicable), closes HTTP, then closes the pool and Redis.

## 7. Risks

| Risk | Mitigation |
|---|---|
| Missing `@Inject` injects `undefined` silently | Every provider has a token; a module-level test per service resolves all providers and asserts they are defined |
| Shutdown order reversed by Nest hook order | `onModuleDestroy` for work that stops before HTTP; per-service shutdown check |
| Parity gaps in 3.3 | Characterization suite; unresolved rows are signed off before the service moves |
| Two stacks coexist in `packages/docs` | Both live until PR 8; each app uses one |
| `@nestjs/swagger` pulling optional peers | Verify in PR 1; fall back to `swagger-ui-express` plus a controller |
| `process.exit(0)` in current handlers skips Nest's own teardown | Replace with `app.close()` and let hooks run; exit code stays 0 |

## 8. Open items for review

1. New package `packages/http` for shared Nest HTTP pieces, or put them in `packages/docs`?
2. Accept the shutdown-hook deviation in 2.4 (runtime stops in `onModuleDestroy`, not `onApplicationShutdown`)?
3. Approve creating the nine GitHub issues matching steps 0 to 8.
