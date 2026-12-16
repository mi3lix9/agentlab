// Whether an agent's owner finished onboarding: done is remembered for good, not done for 10 s, and an agent that
// doesn't answer counts as done, so a sick Accounts app never locks anyone out of T3.
import { invoke } from '@agentlab/core';
import { accounts } from '@agentlab/core/accounts';
import type { Logger } from '@agentlab/platform/log';
import { Context, Effect, Layer } from 'effect';
import { accountsAt } from '@/core/accounts-client.ts';

export type AskDone = (agentId: string, upstream: string) => Promise<boolean>;

export interface SessionsOnboarding {
  notDoneTtlMs: number;
  // whether the agent's owner still has onboarding to do; an agent that can't be asked counts as done
  readonly pending: (agentId: string, upstream: string) => Effect.Effect<boolean>;
}

export class SessionsOnboardingClient extends Context.Service<SessionsOnboardingClient, SessionsOnboarding>()(
  'agentlab/sessions/SessionsOnboardingClient',
) {
  // the ask over the agents' Accounts keys (the folder `keys`)
  static ask(keys: string): AskDone {
    return async (agentId, upstream) =>
      (await invoke(accounts.onboarding, {}, accountsAt(keys, agentId, upstream))).done;
  }

  static make(log: Logger, ask: AskDone): SessionsOnboarding {
    const done = new Set<string>();
    const notDone = new Map<string, number>(); // agent id -> when we learned it (monotonic ms)
    const self: SessionsOnboarding = {
      notDoneTtlMs: 10_000,
      pending: (agentId, upstream) =>
        Effect.promise(async () => {
          if (done.has(agentId)) return false;
          const seen = notDone.get(agentId);
          if (seen !== undefined && performance.now() - seen < self.notDoneTtlMs) return true;
          let isDone: boolean;
          try {
            isDone = await ask(agentId, upstream);
          } catch (error) {
            log.warn(`onboarding state of ${agentId} unknown: ${String(error)}`);
            return false;
          }
          if (isDone) {
            done.add(agentId);
            notDone.delete(agentId);
          } else {
            notDone.set(agentId, performance.now());
          }
          return !isDone;
        }),
    };
    return self;
  }

  static layer(onboarding: SessionsOnboarding): Layer.Layer<SessionsOnboardingClient> {
    return Layer.succeed(SessionsOnboardingClient, onboarding);
  }
}
