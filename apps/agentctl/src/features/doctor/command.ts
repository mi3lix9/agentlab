// `agentctl doctor`: every check the cluster depends on, each with its fix.
import { Context, Effect, Layer } from 'effect';
import { readdirSync } from 'node:fs';
import * as config from '@/core/config.ts';
import type { Cluster } from '@/core/config.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import { ApplyCommand } from '@/features/apply/command.ts';
import { CodeIndexService, type CodeIndex } from '@/features/code-index/index.ts';
import { HostAgentChecksService, type HostAgentChecks } from '@/features/host-agent/index.ts';
import { Checks, render, StacksDeployService, StacksHealthService, type Check } from '@/features/stacks/index.ts';
import { StoragePoolfoldersService, type StoragePoolfolders } from '@/features/storage/index.ts';
import { UpdatesCommand } from '@/features/updates/command.ts';
import { DoctorHostService, type DoctorHost } from './host.service.ts';
import { DoctorNetworkService, type DoctorNetwork } from './network.service.ts';
import { DoctorProbeService, type DoctorProbe } from './probe.service.ts';
import { DoctorSafeguardsService, type DoctorSafeguards } from './safeguards.service.ts';
import { DoctorStacksService, type DoctorStacks } from './stacks.service.ts';
import { DoctorStorageService, type DoctorStorage } from './storage.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { UNITS } from './utils/constants.ts';
import { updateFacts } from './utils/updates.ts';

type Apply = typeof ApplyCommand.Service;
type Deploy = typeof StacksDeployService.Service;
type Health = typeof StacksHealthService.Service;
type Updates = typeof UpdatesCommand.Service;

export interface DoctorRun {
  // every check, in order: the host, what it needs, the disk, then (when Docker is up) the cluster, the access, and the rest
  readonly runAll: (cfg: Cluster) => Effect.Effect<Check[], Fails>;
  // the cluster's own checks: agent folders, the host's units, backups, safeguards, updates, the firewall, networks, stacks
  readonly cluster: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
  // whether each of the host's units runs (part of the cluster's checks)
  readonly unitChecks: (c: Checks) => Effect.Effect<void, Fails>;
  // the gate reads each agent's Accounts key through its group; `gid` is the running gate's group (looked up when not given)
  readonly gateKeys: (cfg: Cluster, c: Checks, gid?: number | null) => Effect.Effect<void, Fails>;
  // the last update's outcome, and whether nightly updates are on
  readonly updates: (cfg: Cluster, c: Checks) => Effect.Effect<void>;
}

export class DoctorCommand extends Context.Service<DoctorCommand, DoctorRun>()('agentlab/doctor/DoctorCommand') {
  static make(
    util: UtilApi,
    probe: DoctorProbe,
    host: DoctorHost,
    storage: DoctorStorage,
    safeguards: DoctorSafeguards,
    network: DoctorNetwork,
    stacks: DoctorStacks,
    deploy: Deploy,
    health: Health,
    apply: Apply,
    updates: Updates,
    hostAgent: HostAgentChecks,
    pool: StoragePoolfolders,
    codeIndex: CodeIndex,
  ): DoctorRun {
    // The running gate's group id, or null when no gate runs.
    const gateGid = (cfg: Cluster): Effect.Effect<number | null, Fails> =>
      Effect.gen(function* grouping() {
        const id = (yield* deploy.containers(cfg, 'agentlab-core', 'gate'))[0];
        if (!id) return null;
        const [rc, out] = yield* util.run(['docker', 'exec', id, 'id', '-g'], { check: false });
        return rc === 0 && /^\d+$/.test(out.trim()) ? Number(out.trim()) : null;
      });

    const gateKeys = (cfg: Cluster, c: Checks, given?: number | null): Effect.Effect<void, Fails> =>
      Effect.gen(function* keying() {
        const gid = given === undefined ? yield* gateGid(cfg) : given;
        if (!(yield* util.isRoot)) {
          c.sudo('gate-keys', "the gate's access to the Accounts keys");
          return;
        }
        const dir = `${cfg.data}/${render.ACCOUNTS_KEYS_DIR}`;
        const keys = (yield* util.isDir(dir)) ? readdirSync(dir).filter((n) => n.endsWith('.key')) : [];
        const bad: string[] = [];
        if (!(yield* apply.gateReadable(dir, 0o750))) bad.push(dir);
        for (const n of keys) {
          if (!(yield* apply.gateReadable(`${dir}/${n}`, 0o640))) bad.push(`${dir}/${n}`);
        }
        const group = gid !== null && gid !== render.GATE_UID;
        c.add(
          'gate-keys',
          !bad.length && !group,
          group
            ? `the gate runs as group ${gid}, but the Accounts keys are group ${render.GATE_UID}'s`
            : bad.length
              ? `the gate can't read ${bad.join(', ')} (not root:${render.GATE_UID} 0750/0640)`
              : 'the gate reads the Accounts keys',
          'agentctl apply',
        );
      });

    const updatesCheck = (cfg: Cluster, c: Checks): Effect.Effect<void> =>
      Effect.map(updates.last(cfg), (last) => {
        for (const fact of updateFacts(cfg.updates.agentlab, last)) c.add(...fact);
      });

    // a unit that is not running says what state it is in (auto-restart: it starts and dies) and where its log is
    const unitChecks = (c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* unitsRunning() {
        for (const unit of UNITS) {
          const active = yield* probe.active(unit);
          const state = active
            ? 'active'
            : `${(yield* probe.show(unit, 'SubState')) || 'not active'} (journalctl -u ${unit})`;
          c.add(`unit-${unit}`, active, `${unit} ${state}`, 'agentctl install');
        }
      });

    const cluster = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* clustering() {
        for (const a of cfg.agents) {
          c.add(
            `agent-dir-${a.id}`,
            yield* util.isDir(`${a.path}/home`),
            `${a.id} files at ${a.path}`,
            'agentctl apply',
          );
        }
        yield* unitChecks(c);
        yield* storage.backups(cfg, c);
        yield* safeguards.safeguards(cfg, c);
        yield* updatesCheck(cfg, c);
        yield* safeguards.dependencies(cfg, c);
        yield* stacks.hostQueue(c);
        c.add(
          'slice',
          yield* util.isDir('/sys/fs/cgroup/agentlab.slice'),
          'agentlab.slice memory cap',
          'agentctl install',
        );
        yield* safeguards.lockCheck(c);
        yield* safeguards.stuck(c);
        if (!(yield* util.isRoot)) {
          c.sudo('firewall', 'the agentlab firewall table (nft needs root)');
        } else {
          const [, rules] = yield* util.run(['nft', 'list', 'set', 'inet', 'agentlab', 'agents'], { check: false });
          const missing = cfg.agents.filter((a) => !rules.includes(config.agentIp(a))).map((a) => a.id);
          c.add(
            'firewall',
            !missing.length,
            missing.length ? `firewall misses ${missing.join(', ')}` : 'firewall covers every agent',
            'agentctl install && agentctl apply',
          );
        }
        for (const [name] of deploy.networks(cfg)) {
          c.add(
            `network-${name}`,
            (yield* util.run(['docker', 'network', 'inspect', name], { check: false }))[0] === 0,
            `network ${name}`,
            'agentctl apply',
          );
        }
        yield* stacks.stacks(cfg, c);
        yield* stacks.t3Connect(cfg, c);
        yield* gateKeys(cfg, c);
      });

    const runAll = (cfg: Cluster): Effect.Effect<Check[], Fails> =>
      Effect.gen(function* running() {
        const c = new Checks();
        yield* host.hostChecks(cfg, c);
        yield* host.prerequisites(cfg, c);
        yield* storage.budget(cfg, c);
        yield* storage.room(cfg, c);
        const up = yield* host.docker(cfg, c);
        yield* host.network(cfg, c);
        if (up) {
          yield* cluster(cfg, c);
          yield* health.coreChecks(cfg, c);
          yield* health.checks(cfg, c);
        }
        yield* host.android(cfg, c);
        yield* host.ios(cfg, c);
        yield* host.gpu(cfg, c);
        yield* storage.volumes(cfg, c);
        yield* network.access(cfg, c);
        yield* hostAgent.checks(cfg, c);
        yield* pool.checks(cfg, c);
        yield* codeIndex.checks(cfg, c, up);
        yield* stacks.coolifyCheck(cfg, c);
        return c.items;
      });

    return { runAll, cluster, unitChecks, gateKeys, updates: updatesCheck };
  }

  static layer: Layer.Layer<
    DoctorCommand,
    never,
    | Util
    | DoctorProbeService
    | DoctorHostService
    | DoctorStorageService
    | DoctorSafeguardsService
    | DoctorNetworkService
    | DoctorStacksService
    | StacksDeployService
    | StacksHealthService
    | ApplyCommand
    | UpdatesCommand
    | HostAgentChecksService
    | StoragePoolfoldersService
    | CodeIndexService
  > = Layer.effect(
    DoctorCommand,
    Effect.gen(function* made() {
      return DoctorCommand.of(
        DoctorCommand.make(
          yield* Util,
          yield* DoctorProbeService,
          yield* DoctorHostService,
          yield* DoctorStorageService,
          yield* DoctorSafeguardsService,
          yield* DoctorNetworkService,
          yield* DoctorStacksService,
          yield* StacksDeployService,
          yield* StacksHealthService,
          yield* ApplyCommand,
          yield* UpdatesCommand,
          yield* HostAgentChecksService,
          yield* StoragePoolfoldersService,
          yield* CodeIndexService,
        ),
      );
    }),
  );
}
