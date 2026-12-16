// docket.db's mention_runs: reads and writes only.
import { and, desc, eq, inArray } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { mentionRuns, type MentionViewRow } from './view.schema.ts';

export class MentionsViewRepository extends Context.Service<
  MentionsViewRepository,
  {
    readonly insert: (row: MentionViewRow) => Effect.Effect<void>;
    readonly get: (id: string) => Effect.Effect<MentionViewRow | undefined>;
    readonly save: (id: string, patch: Partial<MentionViewRow>) => Effect.Effect<void>;
    // the last run a person asked in a thread
    readonly lastAsked: (issue: string, root: string, by: string) => Effect.Effect<MentionViewRow | undefined>;
    // an issue's runs, the oldest first
    readonly ofIssue: (issue: string) => Effect.Effect<MentionViewRow[]>;
    // every run on these issues
    readonly dropOfIssues: (issues: string[]) => Effect.Effect<void>;
  }
>()('agentlab/mentions/MentionsViewRepository') {
  static readonly make = Effect.gen(function* make() {
    const db = yield* Database;
    return {
      insert: (row) => Effect.sync(() => void db.insert(mentionRuns).values(row).run()),
      get: (id) => Effect.sync(() => db.select().from(mentionRuns).where(eq(mentionRuns.id, id)).get()),
      save: (id, patch) =>
        Effect.sync(() => void db.update(mentionRuns).set(patch).where(eq(mentionRuns.id, id)).run()),
      lastAsked: (issue, root, by) =>
        Effect.sync(() =>
          db
            .select()
            .from(mentionRuns)
            .where(and(eq(mentionRuns.issue, issue), eq(mentionRuns.root, root), eq(mentionRuns.by, by)))
            .orderBy(desc(mentionRuns.asked))
            .get(),
        ),
      ofIssue: (issue) =>
        Effect.sync(() =>
          db
            .select()
            .from(mentionRuns)
            .where(eq(mentionRuns.issue, issue))
            .all()
            .sort((a, b) => a.asked - b.asked),
        ),
      dropOfIssues: (issues) =>
        Effect.sync(() => void db.delete(mentionRuns).where(inArray(mentionRuns.issue, issues)).run()),
    } satisfies MentionsViewRepository['Service'];
  });

  static readonly layer = Layer.effect(this, this.make);
}
