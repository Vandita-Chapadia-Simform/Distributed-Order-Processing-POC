import { fileURLToPath } from 'node:url';
import { loadMigrations, type Migration } from '@dop/db';
import { outboxMigration } from '@dop/outbox';

export function orderMigrations(): Migration[] {
  return [outboxMigration, ...loadMigrations(fileURLToPath(new URL('../migrations', import.meta.url)))];
}
