// The host agent's Accounts app, which listens on the host's side of the edge network: a call into it, the T3 projects
// it can say, adding one, and a pairing link for the owner's device.
import { accounts, KEY_HEADER } from '@agentlab/core/accounts';
import type { Call, Input, Output } from '@agentlab/core';
import { runtime } from '@agentlab/core/runtime';
import { answer, curl } from '@agentlab/platform/rpc/curl';
import { Context, Effect, Layer } from 'effect';
import { HOST_AGENT_ADDRESS, HOST_AGENT_ID, type Cluster, type HostAgentProject } from '@/core/config.ts';
import { Failed, Util, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { render } from '@/features/stacks/index.ts';
import { HostAgentCallError } from './errors.ts';
import type { LiveProject } from './utils/hostagent.ts';

const reason = (error: { message?: unknown }): string => (typeof error.message === 'string' ? error.message : '');

export interface HostAgentAccounts {
  // One call: its answer, or the CallError it gave.
  readonly ask: <C extends Call>(
    cfg: Cluster,
    spec: C,
    input: Input<C>,
    timeoutS?: number,
  ) => Effect.Effect<Output<C>, HostAgentCallError | Failed | TimeoutExpired>;
  // the projects in its T3, [] while its Accounts app can't say (before T3 has a database)
  readonly projects: (cfg: Cluster) => Effect.Effect<LiveProject[]>;
  // whether its Accounts app answers (it does not before the unit has started it and T3 has made its database)
  readonly answers: (cfg: Cluster) => Effect.Effect<boolean>;
  // a T3 project of the host agent's own
  readonly addProject: (cfg: Cluster, project: HostAgentProject) => Effect.Effect<void, Failed>;
  // A one-time T3 pairing link from the host's shell, made as the hub's Pair button makes one.
  readonly pair: (cfg: Cluster, label: string) => Effect.Effect<{ url: string; expires: string }, Failed>;
}

export class HostAgentAccountsService extends Context.Service<HostAgentAccountsService, HostAgentAccounts>()(
  'agentlab/host-agent/HostAgentAccountsService',
) {
  static make(util: UtilApi): HostAgentAccounts {
    const ask = <C extends Call>(
      cfg: Cluster,
      spec: C,
      input: Input<C>,
      timeoutS = 60,
    ): Effect.Effect<Output<C>, HostAgentCallError | Failed | TimeoutExpired> =>
      Effect.gen(function* asking() {
        const key = (
          (yield* util.readText(`${cfg.data}/${render.ACCOUNTS_KEYS_DIR}/${HOST_AGENT_ID}.key`)) ?? ''
        ).trim();
        const base = `http://${HOST_AGENT_ADDRESS}:${render.PORTS.accounts}`;
        const asked = yield* Effect.try({
          try: () => curl(spec, input, base, { [KEY_HEADER]: key }, timeoutS),
          catch: (error) => new HostAgentCallError({ message: error instanceof Error ? error.message : '' }),
        });
        const [rc, out] = yield* util.run(asked.argv, { check: false, timeout: timeoutS + 5, input: asked.stdin });
        return yield* Effect.try({
          try: () => answer(spec, rc, out),
          catch: (error) => new HostAgentCallError({ message: error instanceof Error ? error.message : '' }),
        });
      });

    const projects = (cfg: Cluster): Effect.Effect<LiveProject[]> =>
      ask(cfg, runtime.projects, {}).pipe(
        Effect.map((got) => got.projects),
        Effect.catch(() => Effect.succeed([])),
      );

    const answers = (cfg: Cluster): Effect.Effect<boolean> =>
      ask(cfg, runtime.projects, {}).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );

    const addProject = (cfg: Cluster, p: HostAgentProject): Effect.Effect<void, Failed> =>
      ask(cfg, runtime.addProject, { title: p.name, path: p.path }).pipe(
        Effect.asVoid,
        Effect.mapError((error) => new Failed(`T3 did not add ${p.name}: ${reason(error)}`)),
      );

    const pair = (cfg: Cluster, label: string): Effect.Effect<{ url: string; expires: string }, Failed> =>
      Effect.gen(function* pairing() {
        yield* util.needRoot('agentctl host-agent pair');
        if (!cfg.host_agent.enabled) {
          return yield* new Failed('the host agent is off: set [host_agent] enabled = true, then agentctl apply');
        }
        const made = yield* ask(cfg, accounts.pair, {
          kind: 'app',
          label: label || 'host agent',
          host: cfg.domain,
        }).pipe(Effect.mapError((error) => new Failed(`T3 could not make a pairing link: ${reason(error)}`)));
        if (!made.available) return yield* new Failed(`T3 could not make a pairing link: ${made.reason}`);
        yield* util.say(`Open this on the device to pair (one use, until ${made.expires}): ${made.url}`);
        return { url: made.url, expires: made.expires };
      });

    return { ask, projects, answers, addProject, pair };
  }

  static layer: Layer.Layer<HostAgentAccountsService, never, Util> = Layer.effect(
    HostAgentAccountsService,
    Effect.gen(function* made() {
      return HostAgentAccountsService.of(HostAgentAccountsService.make(yield* Util));
    }),
  );
}
