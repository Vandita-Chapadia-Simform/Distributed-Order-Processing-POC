---
paths:
  - "apps/*/src/app.ts"
  - "apps/*/src/main.ts"
  - "apps/*/src/app.module.ts"
  - "apps/*/src/*.controller.ts"
  - "apps/*/src/tokens.ts"
  - "apps/*/src/lifecycle.ts"
  - "packages/http/**"
  - "packages/docs/src/index.ts"
---

# HTTP layer (NestJS)

Every service serves HTTP from NestJS on the Express adapter. It moved from Fastify without changing a response. Decision: `docs/adr/0006-nestjs-for-http-layer.md`; plan and compatibility matrix: `docs/design/nestjs-migration.md`.

## Parity is the contract

The responses the services gave under Fastify are the contract: status, body with its key order, and `Content-Type`. Each app's `http-parity.test.ts` pins them; keep it green without editing its assertions. A new route follows the same shapes (`{ error, message }`, `{ error: 'invalid_request', issues }`). A change to an existing response is an API change, not a refactor: record it in plan section 3.3 and get the user's sign-off.

## Injection

- Every provider has a `Symbol` token in `tokens.ts` and every constructor parameter has `@Inject(TOKEN)`. `tsx` and Vitest emit no `design:paramtypes`, so injecting by class type gives you `undefined` without any error.
- Providers wrap the existing use cases and runtimes through `useValue`. The functions they wrap (`createPlaceOrder`, `startOrderRuntime`, consumers, relays, BullMQ workers) stay as they are.
- `buildApp(options)` remains the test entry point and still accepts fakes for the use cases.
- Decorators need `experimentalDecorators` and nothing more. Leave `emitDecoratorMetadata` off, and keep `tsx` and Vitest as the toolchain: no swc and no `nest build`.

## Controllers

Controllers stay thin: parse the request with the Zod schema from `@dop/contracts` through `ZodValidationPipe`, set headers, and map results to status codes.

- Write path parameters as `{:id}`, not `:id`. Fastify's router matched an empty segment (`/orders/`, `/orders//timeline`) and the route's own validation answered 400; Express needs one character or more and answers 404. The optional group matches the empty segment with the parameter missing, which the same Zod schema rejects with the same 400. `undocumentedRoutes` reads `{:id}` as `{id}`.
- When a route's checks have an order that decides which error a request with two faults gets (ops-api: `X-Operator-Id`, then query or params, then queue), take the raw header, query and params and call the pipe's `transform` in the handler, in that order. Parameter pipes all run before the handler.
- A status that depends on the outcome (409 for a refused replay) is a thrown `ReplyError`: Nest sets the route's status (`@HttpCode`, or its default) over one set with `res.status()`. `@Res({ passthrough: true })` is for headers only. Business decisions stay in the use case. Validation errors keep the shape `{ error: 'invalid_request', issues }`.

## Shutdown order

Each service keeps today's shutdown order (plan section 2.4):

- Background work that stops before HTTP (runtime, projectors, notifier, worker, queue) goes in `onModuleDestroy`.
- Resources that close after HTTP (pool, Redis) go in `onApplicationShutdown`.
- ops-api closes HTTP first, so all of its cleanup goes in `onApplicationShutdown`.

`main.ts` calls `app.enableShutdownHooks(['SIGTERM', 'SIGINT'], { useProcessExit: true })` and lets `app.close()` run the hooks. It does not call `process.exit` itself. `useProcessExit` makes Nest exit 0 once the hooks have run; without it Nest re-sends the signal and the process exits 143. After changing a lifecycle or `main.ts`, run `scripts/sigterm-check.sh <service>`.

`main.ts` keeps starting the pool, migrations and runtime before Nest, as today, and hands them to `buildApp` as one optional `runtime` option. The module registers them with `useValue`; the lifecycle provider only stops them. The module registers the whole runtime object under one `RUNTIME` token, and the lifecycle provider injects that, rather than one token per part. Each part of the runtime type is a `Pick` of only what shutdown calls on it (`Pick<Pool, 'end'>`, `Pick<Worker, 'close'>`), so test fakes need no casts. Inventory and payment still have one token per part (#50). Tests of the HTTP surface leave `runtime` out.

Nest catches a lifecycle hook that throws, logs it and carries on with the rest of the shutdown, then exits 0 (whether it should exit 1 is open in #50). `createHttpApp` keeps Nest's `error` and `fatal` logs on so that failure is printed.

## Shared pieces

- Every service builds its app with `createHttpApp(module, { json })` from `packages/http`. It gives strict, case-sensitive routing, OPTIONS as 404, Fastify's body parsing (`fastifyBody`: 415, 413, `text/plain` as a string), `HttpErrorFilter` and no `X-Powered-By`. Use `json: 'lenient'` (empty body is `{}`, V8 parse message) only for order-service. Every other service uses the default, `'strict'` (Fastify's parser and `FST_ERR_CTP_*` errors).
- Every route is listed in `packages/docs/src/catalogue.ts`.
- `undocumentedRoutes` reads the controller metadata (`PATH_METADATA`, `METHOD_METADATA`).
