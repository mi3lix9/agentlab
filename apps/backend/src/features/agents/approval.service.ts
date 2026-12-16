// The hub's approval of a watch's act, of what the owner saw (seen: the calls' hash, or the fix's commit). With no key
// yet the owner is told so, and the log, instead of the agent refusing an unsigned act.
import { buttonOf, signApproval } from '@agentlab/platform/auth/approval';
import type { Logger } from '@agentlab/platform/log';
import { Context, Effect, Layer } from 'effect';
import { readFileSync } from 'node:fs';
import { Refusal } from '@/core/answer.ts';

export const NO_APPROVAL_KEY = 'approval key not installed: run agentctl update';

export interface ApprovalOptions {
  keyFile: string; // its Ed25519 private key (@agentlab/platform/auth/approval)
  log: Logger;
}

export class AgentsApprovalService extends Context.Service<
  AgentsApprovalService,
  { readonly sign: (act: { id: string; action: string; hit?: string; seen: string }) => Effect.Effect<string, Refusal> }
>()('agentlab/agents/AgentsApprovalService', {
  make: (options: ApprovalOptions) =>
    Effect.succeed({
      sign: (act: { id: string; action: string; hit?: string; seen: string }) =>
        Effect.gen(function* signing() {
          const pem = yield* Effect.try({
            try: () => readFileSync(options.keyFile, 'utf8'),
            catch: (error) => {
              options.log.error(
                `${NO_APPROVAL_KEY} (${options.keyFile}: ${error instanceof Error ? error.message : ''})`,
              );
              return new Refusal(`Couldn't do that: ${NO_APPROVAL_KEY}.`);
            },
          });
          return signApproval(pem, 'hub', buttonOf(act));
        }),
    }),
}) {
  static layer(options: ApprovalOptions): Layer.Layer<AgentsApprovalService> {
    return Layer.effect(this, this.make(options));
  }
}
