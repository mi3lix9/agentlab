// The MCP connectors the owner added (shared by Claude Code and Codex) and code mode, the one `code` server that
// reaches them through a sandbox.
import { set, withLogger } from 'evlog/effect';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import * as claudeai from './utils/claudeai.ts';
import { follow, on, turn } from './utils/codemode.ts';
import { load, migrate, servers } from './utils/connectors.ts';

export class ConnectorsService extends Context.Service<
  ConnectorsService,
  {
    // the connectors that are added, as the companions' tool choices name them
    readonly added: Effect.Effect<{ name: string; what: string }[]>;
    // each connector's file moved to where Claude Code and Codex read it (once, at start)
    readonly migrate: Effect.Effect<void>;
    readonly codeMode: {
      readonly on: Effect.Effect<boolean>;
      // the setting saved, the service started or stopped, the `code` server added or removed -> '' or what went wrong
      readonly turn: (want: boolean) => Effect.Effect<string>;
      // the service runs exactly while code mode is on
      readonly follow: Effect.Effect<void>;
    };
    readonly claudeaiConnectors: {
      readonly on: Effect.Effect<boolean>;
      // the setting saved and Claude Code's settings changed -> '' or what went wrong
      readonly turn: (want: boolean) => Effect.Effect<string>;
      // Claude Code's settings follow the setting (at start, so a new agent is off from its first run)
      readonly follow: Effect.Effect<void>;
    };
  }
>()('agentlab/connectors/ConnectorsService', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    return {
      added: Effect.sync(() => {
        const store = load(ctx);
        return Object.entries(servers(ctx))
          .filter(([name]) => name in store)
          .map(([name, s]) => ({ name, what: s.what }));
      }),
      migrate: Effect.promise(() => migrate(ctx)),
      codeMode: {
        on: Effect.sync(() => on(ctx)),
        turn: (want) =>
          Effect.gen(function* turnCodeMode() {
            const why = yield* Effect.promise(() => turn(ctx, want));
            yield* set({ codeMode: { on: want, failed: why !== '' } });
            return why;
          }).pipe(withLogger('connectors.turn_code_mode')),
        follow: Effect.promise(() => follow(ctx)),
      },
      claudeaiConnectors: {
        on: Effect.sync(() => claudeai.on(ctx)),
        turn: (want) =>
          Effect.gen(function* turnClaudeaiConnectors() {
            const why = yield* Effect.sync(() => claudeai.turn(ctx, want));
            yield* set({ claudeaiConnectors: { on: want, failed: why !== '' } });
            return why;
          }).pipe(withLogger('connectors.turn_claudeai_connectors')),
        follow: Effect.sync(() => {
          const why = claudeai.apply(ctx);
          if (why) ctx.log.warn(why);
        }),
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
