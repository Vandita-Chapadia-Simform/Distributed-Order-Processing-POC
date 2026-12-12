import { fileURLToPath } from 'node:url';
import { loadMigrations, type Migration } from '@dop/db';

export function projectorMigrations(): Migration[] {
  return loadMigrations(fileURLToPath(new URL('../migrations', import.meta.url)));
}
