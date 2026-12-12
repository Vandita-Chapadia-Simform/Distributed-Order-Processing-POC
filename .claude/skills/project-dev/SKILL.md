---
name: project-dev
description: Project development workflow for the Distributed Order Processing POC. Use when implementing a ticket, running or verifying the stack, adding a service or package, or debugging infra, Docker, ports or tooling.
---

# Project development

Design: `docs/design/design.md`. Vocabulary: `CONTEXT.md`. Decisions: `docs/adr/`. Tickets: GitHub issues, one slice each (parent #1); work on branch `<issue>-<slug>`.

## Loop

1. Read the ticket and its blockers; start only when every blocker is closed.
2. Test-first at the three agreed seams: pure Order domain (aggregate, saga), per-service black box on real infra, Compose end-to-end. Test behaviour at those seams, never internals.
3. Run single test files and `pnpm typecheck` as you go; the full gate before finishing is `pnpm lint && pnpm typecheck && pnpm boundaries && pnpm test`.
4. Commit to the branch, then `/create-pr`.

## Layout rules

- `apps/*` never import each other and never read another service's database (ADR-0005); share code through `packages/*`. `pnpm boundaries` enforces it.
- `packages/contracts` depends on `zod` only.
- Workspace packages export TypeScript source; tsx and Vitest run it, so there is no build step.
- A service gets its own database and role in `infra/postgres/init.sql`; new queues and exchanges are declared by the shared topology function, never inline.

## Gotchas

- **Docker needs a password for `sudo`.** The agent cannot supply it. Ask the user to run `sudo docker compose -f infra/docker-compose.yml --profile apps up -d --wait` in their own terminal, then verify from the host: `curl localhost:3001/health`, `psql -h localhost -p 5433`.
- **Postgres is on host port 5433**; 5432 collides with a local install.
- **`init.sql` runs only on an empty data volume.** After editing it, `docker compose down -v` first (wipes local data; say so before asking).
- **TypeScript is pinned to `~6.0`.** typescript-eslint and dependency-cruiser reject 7.x.
- **Dev passwords are in `init.sql`** (role name equals password); never reuse them outside local dev.
