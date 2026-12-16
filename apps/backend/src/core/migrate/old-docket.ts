// The Python Docket's database, read once by the migration for its thread grants only (which companion each T3 chat
// speaks for), read-only; its boards are not carried over and the file stays where it is.
import { SqliteError } from '@agentlab/platform/io/errors';
import { Database } from 'bun:sqlite';
import { Effect } from 'effect';
import { existsSync } from 'node:fs';

export interface OldGrant {
  thread: string;
  companion: string;
  at: number;
}

const grantsOf = (client: Database): OldGrant[] => {
  const table = client.query("select name from sqlite_master where type = 'table' and name = 'grants'").get();
  if (!table) return [];
  const rows = client.query('select thread, companion, at from grants').all() as Record<string, unknown>[];
  return rows
    .filter((r) => typeof r['thread'] === 'string' && typeof r['companion'] === 'string' && r['companion'] !== '')
    .map((r) => ({
      thread: r['thread'] as string,
      companion: r['companion'] as string,
      at: typeof r['at'] === 'number' ? r['at'] : 0,
    }));
};

export const oldGrants = (path: string): Effect.Effect<OldGrant[], SqliteError> =>
  existsSync(path)
    ? Effect.acquireUseRelease(
        Effect.try({
          try: () => new Database(path, { readonly: true }),
          catch: (cause) => new SqliteError({ op: 'open', path, cause }),
        }),
        (client) =>
          Effect.try({ try: () => grantsOf(client), catch: (cause) => new SqliteError({ op: 'read', path, cause }) }),
        (client) =>
          Effect.sync(() => {
            client.close();
          }),
      )
    : Effect.succeed([]);
