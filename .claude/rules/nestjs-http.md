---
paths:
  - "apps/*/src/app.ts"
  - "apps/*/src/main.ts"
  - "apps/*/src/app.module.ts"
  - "apps/*/src/*.controller.ts"
  - "apps/*/src/tokens.ts"
  - "apps/*/src/shutdown.ts"
  - "packages/http/**"
  - "packages/docs/src/index.ts"
---

# HTTP layer (NestJS)

Every service serves HTTP from NestJS on the Express adapter. It moved from Fastify without changing a response. Decision: `docs/adr/0006-nestjs-for-http-layer.md`; plan and compatibility matrix: `docs/design/nestjs-migration.md`.

## Parity is the contract

The responses the services gave under Fastify are the contract: status, body with its key order, and `Content-Type`. Each app's `http-parity.test.ts` pins them; keep it green without editing its assertions. A new route follows the same shapes (`{ error, message }`, `{ error: 'invalid_request', issues }`). A change to an existing response is an API change, not a refactor: record it in plan section 3.3 and get the user's sign-off.

## Injection

- Every provider has a `Symbol` token (the service's own in `tokens.ts`; `SERVICE_NAME` from `@dop/http`) and every constructor parameter has `@Inject(TOKEN)`. `tsx` and Vitest emit no `design:paramtypes`, so injecting by class type gives you `undefined` without any error.
- Providers wrap the existing use cases and runtimes through `useValue`. The functions they wrap (`createPlaceOrder`, `startOrderRuntime`, consumers, relays, BullMQ workers) stay as they are.
- `buildApp(options)` remains the test entry point and still accepts fakes for the use cases.
- Decorators need `experimentalDecorators` and nothing more. Leave `emitDecoratorMetadata` off, and keep `tsx` and Vitest as the toolchain: no swc and no `nest build`.

## Controllers

Controllers stay thin: parse the request with the Zod schema from `@dop/contracts` through `ZodValidationPipe`, set headers, and map results to status codes.

- Write path parameters as `{:id}`, not `:id`. Fastify's router matched an empty segment (`/orders/`, `/orders//timeline`) and the route's own validation answered 400; Express needs one character or more and answers 404. The optional group matches the empty segment with the parameter missing, which the same Zod schema rejects with the same 400. `undocumentedRoutes` reads `{:id}` as `{id}`.
- When a route's checks have an order that decides which error a request with two faults gets (ops-api: `X-Operator-Id`, then query or params, then queue), take the raw header, query and params and call the pipe's `transform` in the handler, in that order. Parameter pipes all run before the handler.
- A status that depends on the outcome (409 for a refused replay) is a thrown `ReplyError`: Nest sets the route's status (`@HttpCode`, or its default) over one set with `res.status()`. `@Res({ passthrough: true })` is for headers only. Business decisions stay in the use case. Validation errors keep the shape `{ error: 'invalid_request', issues }`.

## Composition

`AppModule.register(options)` returns `serviceModule(AppModule, {...})` from `@dop/http`. It provides `SERVICE_NAME`, serves `GET /health` (`HealthController`, or the service's own through `health`, as projector does for its 503), and registers:

- `controllers` and `providers` that exist whatever the options;
- `routes`: groups of `{ provide, useValue, controllers }`. A group whose `useValue` is undefined is left out, so its routes are unmatched (404), as they were under Fastify without that dependency. Add a route that needs a new dependency as a new group, not with an `if` in `register`.
- `shutdown`: the service's `ShutdownPlan`, from `shutdownPlan(runtime)` in its `shutdown.ts`, only when `runtime` is given.

## Shutdown order

Each service keeps its shutdown order (plan section 2.4) in `shutdown.ts`, as named steps:

- `beforeHttp`: background work that stops before the HTTP server closes (runtime, projectors, notifier, worker, queue).
- `afterHttp`: resources that close after it (pool, Redis). ops-api closes HTTP first, so all of its steps are `afterHttp`.

`Shutdown` (from `serviceModule`) runs the steps from Nest's `onModuleDestroy` and `onApplicationShutdown`, in order. Every step runs even when an earlier one throws; each failure is logged as `Shutdown step "<name>" failed`.

`main.ts` calls `closeOnSignals(app)`, not Nest's `enableShutdownHooks`: on SIGTERM or SIGINT it closes the app and exits 1 if a step failed, else 0 (ADR 0007). It does not call `process.exit` itself. After changing `shutdown.ts` or `main.ts`, run `scripts/sigterm-check.sh <service>`.

`main.ts` keeps starting the pool, migrations and runtime before Nest, as it always has, and hands them to `buildApp` as one optional `runtime` option; the shutdown plan only stops them. Each part of the runtime type is a `Pick` of only what shutdown calls on it (`Pick<Pool, 'end'>`, `Pick<Worker, 'close'>`), so test fakes need no casts. Tests of the HTTP surface leave `runtime` out; each app's `shutdown.test.ts` passes fakes and pins the order.

## Shared pieces

- Every service builds its app with `createHttpApp(AppModule.register(options), { json })` from `packages/http`. It gives strict, case-sensitive routing, OPTIONS as 404, Fastify's body parsing (`fastifyBody`: 415, 413, `text/plain` as a string), `HttpErrorFilter` and no `X-Powered-By`. Use `json: 'lenient'` (empty body is `{}`, V8 parse message) only for order-service. Every other service uses the default, `'strict'` (Fastify's parser and `FST_ERR_CTP_*` errors).
- Shared packages use no parameter or method decorator syntax. Services run under `tsx`, which applies the app's tsconfig (and so `experimentalDecorators`) only to the app's own files. In `packages/*`, apply Nest's decorators as calls (`Inject(TOKEN)(Class, undefined, 0)`), or build the provider with `useFactory`. `packages/http`'s `service.test.ts` loads it the way a service does.
- Every route is listed in `packages/docs/src/catalogue.ts`.
- `undocumentedRoutes` reads the controller metadata (`PATH_METADATA`, `METHOD_METADATA`).
