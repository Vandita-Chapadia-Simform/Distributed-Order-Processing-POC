# NestJS migration: Ralph progress

State shared by the Ralph loop iterations (`scripts/ralph/ralph.sh`). The plan is `docs/design/nestjs-migration.md`. The user fills in the issue numbers and checks the gates. The loop updates the status, branch and notes columns.

## Gates (the user checks these)

- [x] **G0 issues**: the nine GitHub issues for steps 0 to 8 exist and their numbers are filled in below (plan open item 3).
- [x] **G1 foundations**: plan open items 1 (`packages/http` or `packages/docs`) and 2 (shutdown-hook deviation) are decided and written under "Decisions".
- [ ] **G2 parity**: the step 0 results are in, and every "to decide" row of plan section 3.3 is resolved and signed off under "Decisions".

## Steps

| Step | Issue | Gates | Status | Branch | Notes |
|---|---|---|---|---|---|
| 0 Characterization tests | #29 | G0 | todo |  |  |
| 1 Nest foundations | #30 | G0 G1 | todo |  |  |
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

## Needs the user

<!-- The loop lists checks it cannot run: e2e, api-tests, demos and shutdown checks on a rebuilt stack. -->

## Learnings

<!-- One line per non-obvious lesson, for later iterations. -->
