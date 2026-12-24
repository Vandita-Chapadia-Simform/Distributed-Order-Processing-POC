---
paths:
  - "**/*.test.ts"
  - "e2e/**"
  - "vitest*.config.ts"
---

# Tests

- **Seams.** Test at the three seams: the pure Order domain (aggregate, saga) in `apps/order-service/src/domain`, a black-box test per service on real infrastructure, and Compose end-to-end in `e2e/`. Assert on behaviour you can observe at the seam: HTTP responses, published messages, rows a client can read, emails in Mailpit.
- **Naming.** A test that needs infrastructure is named `*.int.test.ts`; `pnpm test:unit` skips those files. Anything else is a plain `*.test.ts` and runs without Docker.
- **Isolation.** Each integration file gets its own resources from `@dop/testing`: `createTestDb(testUrls.<db>, <service>Migrations())`, `createTestRedis()` and `testPrefix()` for RabbitMQ names. Release them in `afterAll` (`app.close()`, then `drop()`), so files can run in parallel against the same Compose stack.
- **Docs test.** Each app's `docs.test.ts` checks that every registered route is in the catalogue and that the routes are served. Keep it green whenever you add a route.
- **Migration discipline.** When you move a test to the Nest app (`createTestApp`), only the code that builds the app changes. The `inject({ method, url, headers, payload })` calls and every assertion stay exactly as they are, so a passing test proves parity. The one exception is in `docs.test.ts`: `undocumentedRoutes` takes the Nest app, so `undocumentedRoutes(app, …)` becomes `undocumentedRoutes(app.app, …)`.
- **Infrastructure.** If an integration test fails with a connection error, the Compose infrastructure is down, which is not a code fault. Ask the user to run `pnpm infra:up`, because the agent cannot use Docker.
