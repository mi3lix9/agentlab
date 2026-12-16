// Companions: <data>/state/companions.json is the source of truth; cluster.toml [[companions]] only seeds it once. A
// companion's chat apps are the channels it is attached to (channelops.ts).
import { isCompanionName, RESERVED } from '@agentlab/core/names';
import { Context, Effect, Layer } from 'effect';
import { agent, Config, type Cluster, type ConfigApi } from '@/core/config.ts';
import { Failed, Needs } from '@/core/errors.ts';
import { Plan, stamp, Util, type UtilApi } from '@/core/util.ts';
import { ApplyCommand, type Apply } from '@/features/apply/command.ts';
import { render, StacksDeployService, type StacksDeploy } from '@/features/stacks/index.ts';
import { CompanionsArchiveService, type CompanionsArchive } from './archive.service.ts';
import type { Fails } from '@/core/utils/calling.ts';

export interface CompanionsCommandApi {
  // a companion for the agent: recorded in the state file, then deployed
  readonly create: (
    configPath: string,
    agentId: string,
    name: string,
    displayName?: string,
  ) => Effect.Effect<{ companion: string; agent: string }, Fails>;
  // stops and deletes one of the agent's companions; its data is archived, its code (the agent's checkout) stays
  readonly remove: (
    configPath: string,
    agentId: string,
    name: string,
  ) => Effect.Effect<{ companion: string; agent: string }, Fails>;
  // the agent a companion belongs to
  readonly ownerOf: (cfg: Cluster, name: string) => Effect.Effect<string, Failed>;
}

export class CompanionsCommand extends Context.Service<CompanionsCommand, CompanionsCommandApi>()(
  'agentlab/companions/CompanionsCommand',
) {
  static make(
    util: UtilApi,
    config: ConfigApi,
    apply: Apply,
    deploy: StacksDeploy,
    archives: CompanionsArchive,
  ): CompanionsCommandApi {
    const ownerOf = (cfg: Cluster, name: string): Effect.Effect<string, Failed> => {
      const comp = cfg.companions.find((c) => c.name === name);
      return comp ? Effect.succeed(comp.agent) : Effect.fail(new Failed(`no companion ${name}`));
    };

    return {
      ownerOf,
      create: (configPath, agentId, name, displayName = '') =>
        Effect.gen(function* creating() {
          yield* util.needRoot('agentctl companion create');
          const cfg = yield* config.load(configPath);
          yield* Effect.try({ try: () => agent(cfg, agentId), catch: (error) => error as Failed });
          const policy = cfg.companion_policy;
          if (!policy.self_service) {
            return yield* new Needs(
              'agents may not create companions here ([companion_policy] self_service = false): ask an admin',
            );
          }
          if (!isCompanionName(name) || RESERVED.has(name))
            return yield* new Failed(`'${name}': a companion name is 2-30 lowercase letters, digits and dashes`);
          if (cfg.companions.some((c) => c.name === name))
            return yield* new Failed(`the name ${name} is taken; pick another`);
          const mine = cfg.companions.filter((c) => c.agent === agentId);
          if (policy.max_per_agent && mine.length >= policy.max_per_agent) {
            return yield* new Failed(
              `${agentId} already has ${mine.length} companions (the limit is ${policy.max_per_agent}); remove one first`,
            );
          }
          yield* config.persistSeeds(cfg);
          const state = yield* config.loadState(cfg.data);
          state.companions.push({
            name,
            display_name: (displayName || name).slice(0, 60),
            agent: agentId,
            created_at: stamp(true),
          });
          yield* config.saveState(cfg.data, state);
          yield* apply.apply(
            yield* config.load(configPath),
            configPath,
            false,
            null,
            false,
            new Set([`agentlab-companion-${name}`]),
          );
          yield* util.say(`companion ${name} created for ${agentId}: attach it to a channel to reach it in a chat app`);
          return { companion: name, agent: agentId };
        }),
      remove: (configPath, agentId, name) =>
        Effect.gen(function* removing() {
          yield* util.needRoot('agentctl companion remove');
          const cfg = yield* config.load(configPath);
          const comp = cfg.companions.find((c) => c.name === name);
          if (!comp || comp.agent !== agentId) return yield* new Failed(`${agentId} has no companion ${name}`);
          yield* config.persistSeeds(cfg);
          const plan = new Plan(false, util);
          yield* deploy.remove(cfg, `agentlab-companion-${name}`, plan);
          const state = yield* config.loadState(cfg.data);
          state.companions = state.companions.filter((e) => e['name'] !== name);
          yield* config.saveState(cfg.data, state);
          yield* archives.archive(`${cfg.data}/companions`, name, plan);
          yield* archives.archive(`${cfg.data}/queues`, `companion-${name}`, plan);
          yield* apply.apply(yield* config.load(configPath), configPath, false, null, false, new Set());
          yield* util.say(`companion ${name} removed; its code stays in ${render.companionCheckout(cfg, comp)}`);
          return { companion: name, agent: agentId };
        }),
    };
  }

  static layer: Layer.Layer<
    CompanionsCommand,
    never,
    Util | Config | ApplyCommand | StacksDeployService | CompanionsArchiveService
  > = Layer.effect(
    CompanionsCommand,
    Effect.gen(function* made() {
      return CompanionsCommand.of(
        CompanionsCommand.make(
          yield* Util,
          yield* Config,
          yield* ApplyCommand,
          yield* StacksDeployService,
          yield* CompanionsArchiveService,
        ),
      );
    }),
  );
}
