# Services never import each other or read each other's databases

Each service owns one Postgres database and role; `apps/*` may not import one another, enforced in CI by a boundary lint. Shared code lives only in `packages/*`, and `packages/contracts` depends only on Zod at runtime. This makes "each service owns its data" checkable rather than aspirational.
