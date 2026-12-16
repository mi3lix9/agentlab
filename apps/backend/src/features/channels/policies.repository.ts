// What each attached companion pushed as its policy for a channel (policies and policy_access): reads and writes only.
import { and, asc, eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import type { Policy } from '@agentlab/core/channels';
import { Database } from '@/core/database.ts';
import { policies, policyAccess } from './schema.ts';

export class ChannelsPoliciesRepository extends Context.Service<
  ChannelsPoliciesRepository,
  {
    // null when the companion never pushed one for the channel
    readonly of: (channel: string, companion: string) => Policy | null;
    readonly set: (channel: string, companion: string, policy: Policy, atMs: number) => void;
  }
>()('agentlab/channels/ChannelsPoliciesRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    return {
      of: (channel, companion) => {
        const row = db
          .select()
          .from(policies)
          .where(and(eq(policies.channelId, channel), eq(policies.companionId, companion)))
          .get();
        if (!row) return null;
        const access = db
          .select({ user: policyAccess.userId })
          .from(policyAccess)
          .where(and(eq(policyAccess.channelId, channel), eq(policyAccess.companionId, companion)))
          .orderBy(asc(policyAccess.userId))
          .all()
          .map((r) => r.user);
        return { access, dryRun: row.dryRun };
      },
      set: (channelId, companionId, policy, atMs) => {
        db.transaction((tx) => {
          const row = { dryRun: policy.dryRun, updatedMs: atMs };
          tx.insert(policies)
            .values({ channelId, companionId, ...row })
            .onConflictDoUpdate({ target: [policies.channelId, policies.companionId], set: row })
            .run();
          tx.delete(policyAccess)
            .where(and(eq(policyAccess.channelId, channelId), eq(policyAccess.companionId, companionId)))
            .run();
          for (const userId of new Set(policy.access))
            tx.insert(policyAccess).values({ channelId, companionId, userId }).run();
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
