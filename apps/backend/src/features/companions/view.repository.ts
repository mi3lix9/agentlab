// The agents as their links last told Docket (their own chats' tools, their workspace's repositories) and each one's
// companions: the Docket service's view of what the agent keeps.
import { and, eq, inArray } from 'drizzle-orm';
import { Effect, Context, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { agents, companions } from './view.schema.ts';

export type AgentRow = typeof agents.$inferSelect;
export type CompanionRow = typeof companions.$inferSelect;

export interface CompanionViewStore {
  // the agent's row and its whole list of companions, in one transaction
  replace(agent: AgentRow, list: CompanionRow[]): void;
  agent(id: string): AgentRow | undefined;
  agents(ids: string[]): AgentRow[];
  companion(agent: string, handle: string): CompanionRow | undefined;
  companionsOf(agents: string[]): CompanionRow[];
}

export class CompanionsViewRepository extends Context.Service<CompanionsViewRepository, CompanionViewStore>()(
  'agentlab/companions/CompanionsViewRepository',
  {
    make: Effect.gen(function* make() {
      const db = yield* Database;
      return {
        replace: (agent, list) => {
          db.transaction((tx) => {
            tx.insert(agents).values(agent).onConflictDoUpdate({ target: agents.id, set: agent }).run();
            tx.delete(companions).where(eq(companions.agent, agent.id)).run();
            for (const c of list) tx.insert(companions).values(c).onConflictDoNothing().run();
          });
        },
        agent: (id) => db.select().from(agents).where(eq(agents.id, id)).get(),
        agents: (ids) => (ids.length ? db.select().from(agents).where(inArray(agents.id, ids)).all() : []),
        companion: (agent, handle) =>
          db
            .select()
            .from(companions)
            .where(and(eq(companions.agent, agent), eq(companions.handle, handle)))
            .get(),
        companionsOf: (ids) =>
          ids.length ? db.select().from(companions).where(inArray(companions.agent, ids)).all() : [],
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
