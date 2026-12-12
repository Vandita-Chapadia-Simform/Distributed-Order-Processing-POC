import { fileURLToPath } from 'node:url';
import { loadMigrations, type Migration } from '@dop/db';
import { inboxMigration } from '@dop/messaging';

export function notificationMigrations(): Migration[] {
  return [inboxMigration, ...loadMigrations(fileURLToPath(new URL('../migrations', import.meta.url)))];
}
