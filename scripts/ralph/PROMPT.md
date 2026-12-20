# Ralph iteration: NestJS migration

You are one iteration of a Ralph loop. Each iteration starts with a fresh context and does one small piece of work. Iterations remember things only through files and git, so the state lives in `scripts/ralph/progress.md`.

The work is the step-by-step plan in `docs/design/nestjs-migration.md` (section 5, steps 0 to 8). The decision is `docs/adr/0006-nestjs-for-http-layer.md`. The rules in `.claude/rules/` apply.

## Steps

1. **Orient.** Read `scripts/ralph/progress.md` in full: the step table, the gates, the decisions and the learnings. Then read plan sections 3 and 5 and the parts of section 2 that the next step touches. You are done orienting when you can name the step you will work on and its branch.

2. **Pick the step.** Choose the first row in the step table whose status is `in-progress`, or else the first `todo` row. If every row is `done`, print `<ralph>COMPLETE</ralph>` and stop.

3. **Check the gates.** Each row lists the gates it needs. If a gate is still unchecked, or the row has no issue number, make no changes. Print `<ralph>BLOCKED: <the gate or field the user must fill in></ralph>` and stop. Gates are the user's decisions. Leave them for the user to check.

4. **Get on the branch.**
   - For an `in-progress` row, check out its branch.
   - For a `todo` row, create `<issue>-nestjs-<slug>` from the branch of the previous row, or from `main` for step 0. The branches are stacked because the PRs are reviewed in order.
   - The working tree must be clean before you switch branches.

5. **Do one slice, test first.**
   - Pick the smallest piece of the step that leaves the full check green.
   - Write the failing test at the existing seam first, then make it pass.
   - Run single test files and `pnpm typecheck` as you go.
   - A slice is done when `pnpm lint && pnpm typecheck && pnpm boundaries && pnpm test` exits 0. If integration tests fail with connection errors, the infrastructure is down: print `<ralph>BLOCKED: infra down, run pnpm infra:up</ralph>` and stop.

6. **Record and commit.**
   - Update the row: set its status, branch and notes. Set it to `done` only when every item in plan section 5 for that step is in the branch.
   - List anything the agent cannot verify under "Needs the user", for example `pnpm test:e2e`, `api-tests/*.sh`, `scripts/demo/run-all.sh` with a rebuilt stack, a SIGTERM shutdown check against `pnpm up`, or a sign-off on a row of section 3.3.
   - Add any non-obvious lesson to "Learnings" as one line.
   - Commit the code and `progress.md` together on the branch. Write an imperative message ending with `(#<issue>)`, then a blank line and `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

7. **Report.** Print exactly one marker as the final line:
   - `<ralph>STEP_DONE</ralph>` if the step is now `done`
   - `<ralph>PROGRESS</ralph>` if it is still `in-progress`
   - `<ralph>BLOCKED: <reason></ralph>` if you hit something only the user can resolve

## Guardrails

- **Scope.** Work only on the one step you picked. Make only the changes plan section 4 lists for that step. Contracts, messaging, outbox, streams, use cases, sagas, migrations and response shapes stay exactly as they are.
- **Hand-offs.** Pushing, opening PRs, creating issues and merging are left to the user, who reviews each branch and runs `/create-pr`. Git history only moves forward: new commits on the step branch.
- **Unclear plan.** If the plan is ambiguous or a parity difference appears, record it in `progress.md`, commit, and report `BLOCKED` with the question. Choosing an answer yourself is not allowed.
