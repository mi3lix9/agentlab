// channels.db opened for the person's channels service: the database the targets share, and what an old channels.db leaves
// behind (listed before its migration runs, as the log says each).
import type { SqliteError } from '@agentlab/platform/io/errors';
import { Context, Effect, Layer } from 'effect';
import { Database, MIGRATIONS, type Db } from '@/core/database.ts';
import {
  ATTACHED_TABLES,
  detachedLine,
  detachedRows,
  HAS_TABLE,
  OLD_TABLES,
  removedChannelLine,
  removedChannelRows,
} from './utils/orphans.ts';

export interface OpenedChannels {
  db: Db;
  orphans: string[];
  close: () => void;
}

export class ChannelsDatabaseService extends Context.Service<
  ChannelsDatabaseService,
  {
    // channels.db at `path` ('' : in memory, for tests); `migrations`: tests start from older ones.
    readonly open: (path: string, migrations?: string, now?: number) => Effect.Effect<OpenedChannels, SqliteError>;
  }
>()('agentlab/channels/ChannelsDatabaseService', {
  make: Effect.succeed({
    open: (path: string, migrations: string = MIGRATIONS.channels, now: number = Date.now()) =>
      Effect.gen(function* opening() {
        const orphans: string[] = [];
        const opened = yield* Database.make(path, migrations, now, {
          before: (sqlite) => {
            const hasTable = (name: string): boolean => Boolean(sqlite.query(HAS_TABLE).get(name));
            if (!hasTable('owners') || !hasTable('channels')) return;
            for (const table of OLD_TABLES) {
              const rows = sqlite.query(removedChannelRows(table)).all() as { channel: string; n: number }[];
              for (const r of rows) orphans.push(removedChannelLine(table, r.n, r.channel));
            }
            for (const table of ATTACHED_TABLES) {
              const rows = sqlite.query(detachedRows(table)).all() as {
                channel: string;
                companion: string;
                n: number;
              }[];
              for (const r of rows) orphans.push(detachedLine(table, r.n, r.companion, r.channel));
            }
          },
        });
        return { ...opened, orphans };
      }),
  }),
}) {
  static readonly layer: Layer.Layer<ChannelsDatabaseService> = Layer.effect(this, this.make);
}
