---
paths:
  - "packages/contracts/**"
  - "packages/docs/src/catalogue.ts"
---

# Contracts and the API catalogue

- `packages/contracts` is the single source of truth for request, response, event and message shapes. Its only runtime dependency is `zod`. Services import their schemas from it rather than defining their own copies.
- Changing a schema changes the wire format for every service that uses it. Add new fields as optional, and keep existing field names and error codes such as `operator_required`, `order_not_cancellable` and `idempotency_key_reused`, because `api-tests/`, `e2e/` and `scripts/demo/` assert on them.
- Every HTTP route has an entry in `catalogue.ts` that references its contract schemas. The plan for the NestJS migration leaves contracts and the catalogue untouched.
