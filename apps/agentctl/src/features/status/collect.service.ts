// What `agentctl status` reads from Docker, the disks and the agents' folders.
import { Context, Effect, Layer } from 'effect';
import { person, type AgentCfg, type Cluster } from '@/core/config.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import { AgentsFolderService, type AgentsFolder } from '@/features/agents/index.ts';
import { CompanionsStateService, type CompanionsState } from '@/features/companions/index.ts';
import {
  StorageConvertService,
  StorageDisksService,
  type StorageConvert,
  type StorageDisks,
} from '@/features/storage/index.ts';
import { DOCKET_STACK, StacksDeployService, type StacksDeploy } from '@/features/stacks/index.ts';
import type { Fails } from '@/core/utils/calling.ts';
import {
  containerState,
  fsLabel,
  memoryRows,
  OLD_DOCKET,
  own,
  round1,
  stateIn,
  type AgentStatus,
  type CompanionStatus,
  type ContainerState,
  type OldDocket,
  type Status,
} from './utils/status.ts';

export interface StatusCollect {
  // the agent's disk's filesystem as mounted: 'btrfs (converted 2026-12-01)' once its conversion finished
  fsOf(cfg: Cluster, a: AgentCfg): Effect.Effect<string>;
  // the Python Docket's leftovers in each agent's home (root reads them without following the agent's links)
  oldDocket(cfg: Cluster): Effect.Effect<OldDocket[]>;
  // the state of a service of a stack in one line: 'running healthy', 'exited', 'absent'
  serviceLine(cfg: Cluster, stack: string, service: string): Effect.Effect<string, Fails>;
  // the core services, the agents and the companions as Docker and their folders have them
  collect(cfg: Cluster): Effect.Effect<Status, Fails>;
}

export class StatusCollectService extends Context.Service<StatusCollectService, StatusCollect>()(
  'agentlab/status/StatusCollectService',
) {
  static make(
    util: UtilApi,
    deploy: StacksDeploy,
    disks: StorageDisks,
    convert: StorageConvert,
    folders: AgentsFolder,
    companionState: CompanionsState,
  ): StatusCollect {
    const stateOf = (cfg: Cluster, stack: string, service: string): Effect.Effect<ContainerState, Fails> =>
      Effect.gen(function* stating() {
        const first = (yield* deploy.containers(cfg, stack, service, true))[0];
        if (!first) return { state: 'absent', health: '', container: '' };
        const [rc, out] = yield* util.run(['docker', 'inspect', first], { check: false });
        return containerState(rc ? {} : stateIn(out), first);
      });

    const memory = (ids: string[]): Effect.Effect<Map<string, string>, Fails> =>
      Effect.gen(function* measuring() {
        if (!ids.length) return new Map<string, string>();
        const [, out] = yield* util.run(
          ['docker', 'stats', '--no-stream', '--format', '{{.ID}}\t{{.MemUsage}}', ...ids],
          { check: false },
        );
        return memoryRows(out);
      });

    const serviceLine = (cfg: Cluster, stack: string, service: string): Effect.Effect<string, Fails> =>
      Effect.gen(function* lining() {
        const first = (yield* deploy.containers(cfg, stack, service, true))[0];
        if (!first) return 'absent';
        const [, out] = yield* util.run([
          'docker',
          'inspect',
          '-f',
          '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}',
          first,
        ]);
        return out.trim();
      });

    const fsOf = (cfg: Cluster, a: AgentCfg): Effect.Effect<string> =>
      Effect.gen(function* labelling() {
        const fs = a.storage_unit ? yield* disks.mountFs(a.storage_unit) : '';
        if (fs !== 'btrfs') return fs;
        return fsLabel(fs, yield* convert.progress(cfg, cfg.storage.mode === 'per-person' ? person(a.owner) : 'pool'));
      });

    const oldDocket = (cfg: Cluster): Effect.Effect<OldDocket[]> =>
      Effect.gen(function* looking() {
        const out: OldDocket[] = [];
        for (const a of cfg.agents) {
          const home = `${a.path}/home`;
          const paths: string[] = [];
          for (const [folder, name] of OLD_DOCKET) {
            // no such folder (or not readable as this user): nothing to report
            const there = yield* folders
              .within(home, folder, false, (f) => f.exists(name))
              .pipe(Effect.catchCause(() => Effect.succeed(false)));
            if (there) paths.push(`${home}/${folder}/${name}`);
          }
          if (paths.length) out.push({ agent: a.id, paths });
        }
        return out;
      });

    return {
      fsOf,
      oldDocket,
      serviceLine,
      collect: (cfg) =>
        Effect.gen(function* collecting() {
          const core: Record<string, string> = {};
          for (const svc of ['edge', 'gate', 'hub']) core[svc] = yield* serviceLine(cfg, 'agentlab-core', svc);
          core['docket'] = yield* serviceLine(cfg, DOCKET_STACK, 'docket');
          const [stored] = yield* disks.stored(cfg);
          const agents: AgentStatus[] = [];
          for (const a of cfg.agents) {
            const use = yield* disks.usage(a.storage_unit || a.path);
            const mine = stored.get(a.id);
            agents.push({
              id: a.id,
              owner: a.owner,
              ...(yield* stateOf(cfg, `agentlab-agent-${a.id}`, 'agent')),
              memory_limit: a.memory,
              disk_used_gib: use ? round1(use.used / 2 ** 30) : null,
              disk_size_gib: use ? round1(use.size / 2 ** 30) : null,
              disk_fs: yield* fsOf(cfg, a),
              stored_gib: mine === undefined ? null : round1(mine / 2 ** 30),
            });
          }
          const mem = yield* memory(agents.filter((x) => x.state === 'running').map((x) => x.container));
          for (const x of agents) x.memory = mem.get(x.container.slice(0, 12)) ?? '';
          const companions: CompanionStatus[] = [];
          for (const c of cfg.companions) {
            companions.push({
              name: c.name,
              agent: c.agent,
              ...(yield* stateOf(cfg, `agentlab-companion-${c.name}`, 'companion')),
              ...own(yield* companionState.status(cfg, c)),
            });
          }
          return { core, agents, companions };
        }),
    };
  }

  static layer: Layer.Layer<
    StatusCollectService,
    never,
    | Util
    | StacksDeployService
    | StorageDisksService
    | StorageConvertService
    | AgentsFolderService
    | CompanionsStateService
  > = Layer.effect(
    StatusCollectService,
    Effect.gen(function* made() {
      return StatusCollectService.of(
        StatusCollectService.make(
          yield* Util,
          yield* StacksDeployService,
          yield* StorageDisksService,
          yield* StorageConvertService,
          yield* AgentsFolderService,
          yield* CompanionsStateService,
        ),
      );
    }),
  );
}
