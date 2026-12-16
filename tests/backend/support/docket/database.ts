// docket.db as the tests open it: migrated, with its changes feed's triggers and its search index made after the
// migrations.
import { MIGRATIONS, openDatabase, type Db } from '#backend/src/core/database.ts';
import { IssuesRepository } from '#backend/src/features/issues/index.ts';

// The database at `path` ('' : in memory), migrated. `migrations`: a test starts from older ones.
export function openDb(path: string, now = Date.now(), migrations = MIGRATIONS.docket): Db {
  return openDatabase(path, migrations, now, IssuesRepository.databaseHooks(migrations)).db;
}
