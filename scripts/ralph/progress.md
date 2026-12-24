# NestJS migration: Ralph progress

State shared by the Ralph loop iterations (`scripts/ralph/ralph.sh`). The plan is `docs/design/nestjs-migration.md`. The user fills in the issue numbers and checks the gates. The loop updates the status, branch and notes columns.

## Gates (the user checks these)

- [x] **G0 issues**: the nine GitHub issues for steps 0 to 8 exist and their numbers are filled in below (plan open item 3).
- [x] **G1 foundations**: plan open items 1 (`packages/http` or `packages/docs`) and 2 (shutdown-hook deviation) are decided and written under "Decisions".
- [ ] **G2 parity**: the step 0 results are in, and every "to decide" row of plan section 3.3 is resolved and signed off under "Decisions".

## Steps

| Step | Issue | Gates | Status | Branch | Notes |
|---|---|---|---|---|---|
| 0 Characterization tests | #29 | G0 | done | 29-nestjs-characterization-tests | `apps/*/src/http-parity.test.ts` (in-process `buildApp` + `inject`, no Docker) and helpers in `@dop/testing` (`httpShape`, `jsonShape`, `routeNotFound`, `internalError`). Matrix 3.3 "Fastify today" filled in. |
| 1 Nest foundations | #30 | G0 G1 | done | 30-nestjs-foundations | `packages/http` (`createHttpApp`, `configureHttp`, `HttpErrorFilter`, `ReplyError`, `ZodValidationPipe`), Nest `setupDocs` and `undocumentedRoutes` in `@dop/docs`, `createTestApp` in `@dop/testing`. Proven by a throwaway module in `packages/http/src/http.test.ts`. The G2-dependent parser and routing behaviour is still to add, before step 2. |
| 2 inventory-service | #31 | G0 G1 G2 | todo |  |  |
| 3 payment-service | #32 | G0 G1 G2 | todo |  |  |
| 4 notification-service | #33 | G0 G1 G2 | todo |  |  |
| 5 projector-service | #34 | G0 G1 G2 | todo |  |  |
| 6 ops-api | #35 | G0 G1 G2 | todo |  |  |
| 7 order-service | #36 | G0 G1 G2 | todo |  |  |
| 8 Cleanup | #37 | G0 G1 G2 | todo |  |  |

Status values: `todo`, `in-progress`, `done` (done means code-complete on the branch and awaiting review).

## Decisions

- 2026-12-20, open item 1: the shared Nest HTTP pieces (`ZodValidationPipe`, `HttpErrorFilter`, `configureHttp`) go in a new package, `packages/http`, used by all six services. `packages/docs` stays only about docs.
- 2026-12-20, open item 2: the shutdown-hook deviation is accepted. Background work stops in `onModuleDestroy`, before HTTP closes; the pool and Redis close in `onApplicationShutdown`; ops-api does all its cleanup in `onApplicationShutdown`.
- 2026-12-20, open item 3: the issues already exist. #28 is the parent, and #29 to #37 are steps 0 to 8.
- 2026-12-24, step 1: `createTestApp` uses light-my-request (same semantics as Fastify's `inject`), not Supertest. `configureHttp` gets only what G2 does not decide. README.md and CLAUDE.md list NestJS from step 1 on (rule `.claude/rules/docs.md`), not only from step 8.
- 2026-12-24, characterization test location (plan section 4): one `http-parity.test.ts` per app, in-process through `buildApp` and `inject`, plain `*.test.ts` so `pnpm test` runs it without Docker. Each later step swaps only the app builder for `createTestApp`; `e2e/` is not used for it.

## Needs the user

<!-- The loop lists checks it cannot run: e2e, api-tests, demos and shutdown checks on a rebuilt stack. -->

- Step 0, for G2: decide the plan for these section 3.3 findings before step 2.
  - Unsupported content type: Fastify answers 415 (`FST_ERR_CTP_INVALID_MEDIA_TYPE`) and accepts `text/plain` as a string. Replicate in Nest, or accept the difference?
  - Trailing slash and case: Fastify is strict (404). Express is not by default. Turn on `strict` and `caseSensitive` routing in `configureHttp`, or accept?
  - OPTIONS on a known path: Fastify answers 404. Express answers 200 with `Allow`. Replicate?
  - Malformed and empty JSON differ by service: order-service's custom parser gives `{statusCode,error,message}` and reads empty as `{}`. projector and ops-api give Fastify's `FST_ERR_CTP_*` bodies, and empty JSON is a 400. Should `packages/http` reproduce both per service, or unify on one?
  - The 415 and 400 bodies carry a Fastify `code` field (`FST_ERR_CTP_*`). Keep the literal codes in Nest?

## Learnings

<!-- One line per non-obvious lesson, for later iterations. -->

- With `bodyParser: false`, body-parser leaves an empty JSON body `undefined`, so `parseJson` decides from the `Content-Type` header, not from `req.body`. Express also answers HEAD with the first matching GET route, so a `@Head` route declared after a `GET :param` route is never reached.

- Each app's `buildApp` runs in-process with fake use cases, a fake `Pool` or a fake `Ops`, so HTTP parity can be checked without infrastructure. Compare raw `res.body` text (via `jsonShape`), not `res.json()`, so key order counts.
