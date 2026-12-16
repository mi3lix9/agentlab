// companion.db's polls: reads and writes, no rules. (The hub reads the same table through companions/utils/companion-db.ts,
// on its own read-only connection.)
import type { PollRow } from '@agentlab/platform/companion';
import { eq, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { pollOptions, pollVoters, polls } from './schema.ts';
import { pollInsert } from './utils/columns.ts';

export class PostsRepository extends Context.Service<
  PostsRepository,
  {
    // each poll, written when it differs from what was written last
    readonly polls: (rows: readonly PollRow[]) => Effect.Effect<void>;
  }
>()('agentlab/posts/PostsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    const written = new Map<string, string>(); // poll id -> its JSON last written

    const write = (rows: readonly PollRow[]) =>
      Effect.sync(() => {
        const changed = rows.filter((p) => written.get(p.id) !== JSON.stringify(p));
        if (!changed.length) return;
        const at = Date.now();
        db.transaction((tx) => {
          tx.insert(polls)
            .values(changed.map((p) => pollInsert(p, at)))
            .onConflictDoUpdate({
              target: polls.id,
              set: {
                task: sql`excluded.task`,
                open: sql`excluded.open`,
                closes: sql`excluded.closes_ms`,
                updated: sql`excluded.updated_ms`,
                closed_ms: sql`excluded.closed_ms`,
                question: sql`excluded.question`,
                channel: sql`excluded.channel`,
                link: sql`excluded.link`,
                multiple: sql`excluded.multiple`,
              },
            })
            .run();
          for (const p of changed) {
            tx.delete(pollOptions).where(eq(pollOptions.pollId, p.id)).run(); // its voters go with them
            if (p.options.length)
              tx.insert(pollOptions)
                .values(p.options.map((o, position) => ({ pollId: p.id, position, label: o.label, votes: o.votes })))
                .run();
            const voters = p.options.flatMap((o, option) =>
              o.voters.map((v, position) => ({ pollId: p.id, option, position, name: v.name, avatar: v.avatar })),
            );
            if (voters.length) tx.insert(pollVoters).values(voters).run();
          }
        });
        for (const p of changed) written.set(p.id, JSON.stringify(p));
      });

    return { polls: write };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
