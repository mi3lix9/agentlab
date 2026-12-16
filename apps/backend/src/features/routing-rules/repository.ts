// The one writer of each companion's config.db (@agentlab/platform/companion's config tables): what its owner sets on the
// hub. The companion reads it; companion.db stays the companion's alone. Reads and writes, no rules; a companion is its
// data folder (<data>/companions/<name>). A config.db is brought to the current schema when first written, a copy of the
// Python hub's file kept before.
import {
  CONFIG_MIGRATIONS,
  instructions as instructionsTable,
  noticePrefs,
  routingRules,
} from '@agentlab/platform/companion';
import { asc, eq, sql } from 'drizzle-orm';
import { Database } from 'bun:sqlite';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { Context, Effect, Layer } from 'effect';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { storedValue } from './utils/stored.ts';

export type Json = Record<string, unknown>;

// A row of the channel_settings table an older hub kept (the channels service keeps these now).
export interface LegacySetting {
  app: string;
  home: number;
  paused: number;
  by: string;
}

// A row of the channel_features table an older hub kept (the channels service keeps these now): the value as stored,
// null when there was none.
export interface LegacyFeature {
  app: string;
  feature: string;
  value: unknown;
  by: string;
}

export interface RuleRow {
  id: string;
  position: number;
  enabled: boolean;
  match: Json;
  action: Json;
  note: string;
}

export interface RoutingRulesStore {
  // where each kind of notice goes, as stored (kind -> destination)
  readonly notices: (dir: string) => Record<string, string>;
  // the rules in order, as stored
  readonly rules: (dir: string) => RuleRow[];
  // scope -> the owner's instructions
  readonly instructions: (dir: string) => Record<string, string>;
  readonly addRule: (dir: string, row: RuleRow, by: string) => void;
  readonly replaceRule: (dir: string, row: RuleRow, by: string) => void;
  // deletes it; positions stay 0..n-1
  readonly deleteRule: (dir: string, id: string) => void;
  // positions follow this order
  readonly order: (dir: string, ids: readonly string[]) => void;
  readonly setNotice: (dir: string, kind: string, dest: string, by: string) => void;
  readonly setInstructions: (dir: string, scope: string, text: string, by: string) => void;
  // the home and paused rows an older hub kept here, which the channels service keeps now on each attachment; null
  // when there is no such table (a config.db made since, or none yet)
  readonly legacySettings: (dir: string) => LegacySetting[] | null;
  // drops the legacy table once the channels service has its rows, a copy of config.db as it was kept first
  readonly dropLegacySettings: (dir: string) => void;
  // the feature values the owner set, which the channels service keeps now on each attachment; null when there is no
  // such table (a config.db made since, or none yet)
  readonly legacyFeatures: (dir: string) => LegacyFeature[] | null;
  // drops the legacy table once the channels service has its values, a copy of config.db as it was kept first
  readonly dropLegacyFeatures: (dir: string) => void;
  // an existing config.db brought to the current schema now; false when there is none yet
  readonly upgrade: (dir: string) => boolean;
}

const now = (): number => Date.now();
const pathOf = (dir: string): string => join(dir, 'config.db');

export class RoutingRulesRepository extends Context.Service<RoutingRulesRepository, RoutingRulesStore>()(
  'agentlab/routing-rules/RoutingRulesRepository',
  {
    make: Effect.sync((): RoutingRulesStore => {
      // The tables the stored config has (a Python hub made them one by one, as it needed each).
      const tablesOf = (client: Database): Set<string> => {
        const rows = client.query("select name from sqlite_master where type = 'table'").all() as { name: string }[];
        return new Set(rows.map((r) => r.name));
      };

      // positions stay 0..n-1
      const renumber = (db: SQLiteBunDatabase, ids: string[]): void => {
        ids.forEach((id, n) => {
          db.update(routingRules).set({ position: n }).where(eq(routingRules.id, id)).run();
        });
      };

      // config.db read-only; `fallback` when it isn't there yet (nothing set) or can't be read now. Kept in SQLite's
      // rollback journal (not WAL): a WAL file made by the hub (root) can't be opened read-only by the companion.
      const reading = <T>(path: string, fallback: T, read: (db: SQLiteBunDatabase, tables: Set<string>) => T): T => {
        if (!existsSync(path)) return fallback;
        let client: Database | undefined;
        try {
          client = new Database(path, { readonly: true });
          client.run('pragma busy_timeout = 3000');
          return read(drizzle({ client }), tablesOf(client));
        } catch {
          return fallback;
        } finally {
          client?.close();
        }
      };

      // A copy of config.db as it is, kept at <folder>/config.db (never replaced once there).
      const keepCopy = (client: Database, folder: string): void => {
        const target = join(folder, 'config.db');
        if (existsSync(target)) return;
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        client.run(`vacuum into '${target.replaceAll("'", "''")}'`);
      };

      // A copy of config.db before the migration about to run changes it: <dir>/.pre-ts-hub/<step>/config.db. Not the
      // companion's own .pre-ts: a folder the hub (root) made there would keep the companion from adding to it.
      const backup = (client: Database, dir: string): void => {
        const done = tablesOf(client).has('__drizzle_migrations')
          ? (client.query('select count(*) as n from __drizzle_migrations').get() as { n: number }).n
          : 0;
        const next = CONFIG_MIGRATIONS[done];
        if (next) keepCopy(client, join(dir, '.pre-ts-hub', next.name));
      };

      // A config.db brought to the current schema, copied first when a migration is to change it.
      const upgraded = (client: Database, existed: boolean, dir: string): SQLiteBunDatabase => {
        client.run('pragma busy_timeout = 3000');
        client.run('pragma journal_mode = delete');
        if (existed) backup(client, dir);
        const db = drizzle({ client });
        migrate(db, CONFIG_MIGRATIONS);
        return db;
      };

      // config.db for writing: made (or brought to the current schema), the write one transaction.
      const writing = <T>(dir: string, write: (db: SQLiteBunDatabase) => T): T => {
        mkdirSync(dir, { recursive: true });
        const path = pathOf(dir);
        const existed = existsSync(path);
        const client = new Database(path, { create: true });
        try {
          return upgraded(client, existed, dir).transaction((tx) => ({ value: write(tx) })).value;
        } finally {
          client.close();
        }
      };

      return {
        notices: (dir) =>
          reading<Record<string, string>>(pathOf(dir), {}, (db, tables) =>
            tables.has('notice_prefs')
              ? Object.fromEntries(
                  db
                    .select({ kind: noticePrefs.kind, dest: noticePrefs.dest })
                    .from(noticePrefs)
                    .all()
                    .map((p) => [p.kind, p.dest]),
                )
              : {},
          ),
        rules: (dir) =>
          reading<RuleRow[]>(pathOf(dir), [], (db, tables) =>
            tables.has('routing_rules')
              ? db
                  .select({
                    id: routingRules.id,
                    position: routingRules.position,
                    enabled: routingRules.enabled,
                    match: routingRules.match,
                    action: routingRules.action,
                    note: routingRules.note,
                  })
                  .from(routingRules)
                  .orderBy(asc(routingRules.position))
                  .all()
              : [],
          ),
        instructions: (dir) =>
          reading<Record<string, string>>(pathOf(dir), {}, (db, tables) =>
            tables.has('instructions')
              ? Object.fromEntries(
                  db
                    .select({ scope: instructionsTable.scope, text: instructionsTable.text })
                    .from(instructionsTable)
                    .all()
                    .map((i) => [i.scope, i.text]),
                )
              : {},
          ),
        addRule: (dir, row, by) => {
          writing(dir, (db) =>
            db
              .insert(routingRules)
              .values({ ...row, updated: now(), by })
              .run(),
          );
        },
        replaceRule: (dir, row, by) => {
          writing(dir, (db) =>
            db
              .update(routingRules)
              .set({ ...row, updated: now(), by })
              .where(eq(routingRules.id, row.id))
              .run(),
          );
        },
        deleteRule: (dir, id) => {
          writing(dir, (db) => {
            db.delete(routingRules).where(eq(routingRules.id, id)).run();
            renumber(
              db,
              db
                .select()
                .from(routingRules)
                .orderBy(asc(routingRules.position))
                .all()
                .map((r) => r.id),
            );
          });
        },
        order: (dir, ids) => {
          writing(dir, (db) => {
            renumber(db, [...ids]);
          });
        },
        setNotice: (dir, kind, dest, by) => {
          writing(dir, (db) =>
            db
              .insert(noticePrefs)
              .values({ kind, dest, updated: now(), by })
              .onConflictDoUpdate({ target: noticePrefs.kind, set: { dest, updated: now(), by } })
              .run(),
          );
        },
        setInstructions: (dir, scope, text, by) => {
          writing(dir, (db) =>
            db
              .insert(instructionsTable)
              .values({ scope, text, updated: now(), by })
              .onConflictDoUpdate({ target: instructionsTable.scope, set: { text, updated: now(), by } })
              .run(),
          );
        },
        legacySettings: (dir) =>
          reading<LegacySetting[] | null>(pathOf(dir), null, (db, tables) =>
            tables.has('channel_settings')
              ? db.all<LegacySetting>(sql`select app, home, paused, by from channel_settings order by app`)
              : null,
          ),
        dropLegacySettings: (dir) => {
          if (!existsSync(pathOf(dir))) return;
          const client = new Database(pathOf(dir));
          try {
            client.run('pragma busy_timeout = 3000');
            if (!tablesOf(client).has('channel_settings')) return;
            keepCopy(client, join(dir, '.pre-channels-v2'));
            client.run('drop table channel_settings');
          } finally {
            client.close();
          }
        },
        legacyFeatures: (dir) =>
          reading<LegacyFeature[] | null>(pathOf(dir), null, (db, tables) => {
            if (!tables.has('channel_features')) return null;
            // every column the table has, read by name: an older table may lack one
            return db.all(sql`select * from channel_features order by app, feature`).map((r) => ({
              app: String(r['app']),
              feature: String(r['feature']),
              value: storedValue(r['value']),
              by: typeof r['by'] === 'string' ? r['by'] : '',
            }));
          }),
        dropLegacyFeatures: (dir) => {
          if (!existsSync(pathOf(dir))) return;
          const client = new Database(pathOf(dir));
          try {
            client.run('pragma busy_timeout = 3000');
            if (!tablesOf(client).has('channel_features')) return;
            keepCopy(client, join(dir, '.pre-channels-features'));
            client.run('drop table channel_features');
          } finally {
            client.close();
          }
        },
        upgrade: (dir) => {
          if (!existsSync(pathOf(dir))) return false;
          const client = new Database(pathOf(dir));
          try {
            upgraded(client, true, dir);
            return true;
          } finally {
            client.close();
          }
        },
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
