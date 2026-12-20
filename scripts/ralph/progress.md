# NestJS migration: Ralph progress

State shared by the Ralph loop iterations (`scripts/ralph/ralph.sh`). The plan is `docs/design/nestjs-migration.md`. The user fills in the issue numbers and checks the gates. The loop updates the status, branch and notes columns.

## Gates (the user checks these)

- [ ] **G0 issues**: the nine GitHub issues for steps 0 to 8 exist and their numbers are filled in below (plan open item 3).
- [ ] **G1 foundations**: plan open items 1 (`packages/http` or `packages/docs`) and 2 (shutdown-hook deviation) are decided and written under "Decisions".
- [ ] **G2 parity**: the step 0 results are in, and every "to decide" row of plan section 3.3 is resolved and signed off under "Decisions".

## Steps

| Step | Issue | Gates | Status | Branch | Notes |
|---|---|---|---|---|---|
| 0 Characterization tests |  | G0 | todo |  |  |
| 1 Nest foundations |  | G0 G1 | todo |  |  |
| 2 inventory-service |  | G0 G1 G2 | todo |  |  |
| 3 payment-service |  | G0 G1 G2 | todo |  |  |
| 4 notification-service |  | G0 G1 G2 | todo |  |  |
| 5 projector-service |  | G0 G1 G2 | todo |  |  |
| 6 ops-api |  | G0 G1 G2 | todo |  |  |
| 7 order-service |  | G0 G1 G2 | todo |  |  |
| 8 Cleanup |  | G0 G1 G2 | todo |  |  |

Status values: `todo`, `in-progress`, `done` (done means code-complete on the branch and awaiting review).

## Decisions

<!-- The user records answers to the plan's open items and the parity sign-offs here. -->

## Needs the user

<!-- The loop lists checks it cannot run: e2e, api-tests, demos and shutdown checks on a rebuilt stack. -->

## Learnings

<!-- One line per non-obvious lesson, for later iterations. -->
