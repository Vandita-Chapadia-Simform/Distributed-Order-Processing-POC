---
paths:
  - "apps/*/migrations/**"
  - "apps/*/src/migrations.ts"
  - "infra/postgres/**"
  - "packages/db/**"
---

# Database

- **Ownership.** Each service owns one database and role (ADR 0005). Its SQL only reads and writes its own tables.
- **Migrations.** Migrations are plain SQL files in `apps/<service>/migrations`, loaded in name order by `loadMigrations`. To change the schema, add a new numbered file. Shared migrations (`outboxMigration`, `inboxMigration`) are listed in the service's `migrations.ts`.
- **Event store.** The order event store is append-only. Never update or delete an event.
- **New database.** A new database or role goes in `infra/postgres/init.sql`. That file runs only on an empty data volume, so to apply a change the user has to run `docker compose down -v`, which wipes local data. Say so before asking.
- **Dev passwords.** The passwords in `init.sql` (each one equals its role name) are for local development only.
