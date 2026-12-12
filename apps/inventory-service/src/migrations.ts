import { fileURLToPath } from 'node:url';
import { loadMigrations, type Migration } from '@dop/db';
import { inboxMigration } from '@dop/messaging';
import { outboxMigration } from '@dop/outbox';

export function inventoryMigrations(): Migration[] {
  return [outboxMigration, inboxMigration, ...loadMigrations(fileURLToPath(new URL('../migrations', import.meta.url)))];
}
