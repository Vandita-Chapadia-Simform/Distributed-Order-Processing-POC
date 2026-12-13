---
status: proposed
---

# NestJS (Express adapter) for the HTTP layer of every service

Every service's HTTP layer moves from Fastify to NestJS on its default Express adapter, to standardise on modules, controllers, dependency injection and one set of module boundaries. Only the HTTP and composition layer changes: `packages/contracts`, messaging, outbox, streams, the saga, database schemas, API behaviour and the OpenAPI catalogue stay as they are. The plan, inventory and compatibility matrix are in `docs/design/nestjs-migration.md`.

## Decisions and why

- **Thin Nest layer, workers stay plain.** Each service gets an `AppModule` whose `useFactory` providers hold the existing pool, runtime and use cases. The consumers, relays and BullMQ workers are not rewritten as Nest providers: that would touch the messaging and saga code this decision keeps out of scope. The runtime is started in `onModuleInit` and stopped in `onModuleDestroy`, not `onApplicationShutdown`: Nest runs `onApplicationShutdown` only after the HTTP server has closed, and today the workers stop first.
- **Explicit `@Inject(SYMBOL)` tokens.** `tsx` and Vitest do not emit `design:paramtypes`, so injection by class type would silently inject `undefined`. Explicit tokens keep the current toolchain (no swc, no `nest build`) at the cost of verbosity. This needs `experimentalDecorators` in the root `tsconfig.json`; `emitDecoratorMetadata` is not needed. A spike confirmed Nest 12 boots under `tsx` and Vitest this way.
- **Zod stays the validator.** A `ZodValidationPipe` plus exception filters reproduce today's error bodies. `class-validator`, `class-transformer` and `nestjs-zod` are rejected: they would change error shapes or add dependencies, and `packages/contracts` must remain the one source of truth.
- **Fastify's response behaviour is the contract.** Nest's defaults differ (for example the 404 body reads `Cannot GET /x`, not `Route GET:/x not found`). We pin Fastify's current responses with characterization tests first, then make Nest match them or record the difference for a decision.
- **Route documentation is checked through Nest metadata** (`DiscoveryService` with `PATH_METADATA` and `METHOD_METADATA`), not by reading Express's router stack.

## Considered options

- Express alone: a smaller change, but no shared module or DI structure, which is the point of the migration.
- Next.js Route Handlers: rejected; services are long-running processes with consumers and relays, and Route Handlers are not.
- Rewriting workers as `@nestjs/bullmq` and microservice transports: rejected as unrelated architectural change.
- Build-tool change (swc, `nest build`) to get metadata-based injection: rejected for now; revisit if the `@Inject` boilerplate becomes a burden.

## Consequences

- Hard to reverse once all six services move: the controllers and modules are Nest-shaped. That is why it is done service by service, with Fastify removed only in the last PR.
- During the migration two HTTP stacks coexist, and `packages/docs` serves both until the final PR.
- Fastify's request-handling quirks that clients could depend on are now an explicit, tested contract rather than framework behaviour.
