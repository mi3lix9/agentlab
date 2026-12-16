// `agentctl status`: agents, health, memory and disk at a glance, plus the host's jobs and dependencies.
import { stallFile, stallLine } from '@agentlab/core/stall-rules';
import { Context, Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { Needs } from '@/core/errors.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import { CompanionsStateService, template, type CompanionsState } from '@/features/companions/index.ts';
import { deps, DepsService, type Deps } from '@/features/deps/index.ts';
import { HostAgentStateService, type HostAgentState } from '@/features/host-agent/index.ts';
import { PrivilegesService, type Privileges } from '@/features/privileges/index.ts';
import { StacksQueuesService, type StacksQueues } from '@/features/stacks/index.ts';
import {
  StorageConvertService,
  StorageDisksService,
  type StorageConvert,
  type StorageDisks,
} from '@/features/storage/index.ts';
import { UpdatesRecordsService, type UpdatesRecords } from '@/features/updates/index.ts';
import { StatusCollectService, type StatusCollect } from './collect.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { agentLine, budgetLine, headline, jobLine, whyLine, type Status } from './utils/status.ts';

export interface StatusRun {
  // the cluster's state, said line by line and returned whole (for --json)
  readonly show: (cfg: Cluster) => Effect.Effect<Status, Fails>;
}

export class StatusCommand extends Context.Service<StatusCommand, StatusRun>()('agentlab/status/StatusCommand') {
  static make(
    util: UtilApi,
    collect: StatusCollect,
    queues: StacksQueues,
    privileges: Privileges,
    disks: StorageDisks,
    convert: StorageConvert,
    hostAgent: HostAgentState,
    records: UpdatesRecords,
    dependencies: Deps,
    companions: CompanionsState,
  ): StatusRun {
    return {
      show: (cfg) =>
        Effect.gen(function* showing() {
          if (!(yield* util.isRoot) && !(yield* privileges.dockerOk)) {
            const e = new Needs(
              'status reads Docker, which this user cannot reach: run `sudo agentctl status` (or join the docker group)',
            );
            e.result = { needs: 'sudo', command: 'sudo agentctl status' };
            return yield* e;
          }
          const s = yield* collect.collect(cfg);
          yield* util.say(headline(cfg));
          yield* util.say(
            `  core: ${Object.entries(s.core)
              .map(([k, v]) => `${k} ${v}`)
              .join('  ')}`,
          );
          const stalled = stallLine(yield* util.loadObject(stallFile(cfg)), (yield* util.now) * 1000);
          if (stalled) {
            s.stall = stalled;
            yield* util.say(`  ! ${stalled}`);
          }
          for (const a of s.agents) yield* util.say(agentLine(a));
          s.conversions = Object.fromEntries([...(yield* convert.lines(cfg))].map(([disk, [, text]]) => [disk, text]));
          for (const [disk, text] of Object.entries(s.conversions)) yield* util.say(`  ${disk} disk: ${text}`);
          s.budget = yield* disks.budget(cfg);
          yield* util.say(`  disk budget: ${s.budget ? budgetLine(s.budget) : 'not measured yet'}`);
          for (const c of s.companions) {
            const mine = c.status ? `  ${c.status}` : '';
            yield* util.say(
              `  companion ${c.name.padEnd(10)} ${c.state} ${c.health}${mine}  (agent ${c.agent})${whyLine(c)}`,
            );
          }
          if (cfg.host_agent.enabled) {
            const h = yield* hostAgent.collect(cfg);
            s.host_agent = h;
            const codexOff = yield* hostAgent.codexOff(cfg.host_agent.home);
            const out = Object.entries(h.signed_in)
              .filter(([name, ok]) => !ok && !(name === 'codex' && codexOff))
              .map(([name]) => name);
            const signed = out.length ? `not signed in to ${out.join(', ')}` : 'signed in';
            yield* util.say(
              `  host agent     ${(h.active ? 'running' : 'stopped').padEnd(18)} ${h.url}  ${signed}  (root on this host)`,
            );
          }
          const last = yield* records.last(cfg);
          s.update = last;
          if (Object.keys(last).length) {
            const later = last.agents_deferred?.length ? `; waiting: ${last.agents_deferred.join(', ')}` : '';
            const err = last.error ? `: ${last.error}` : '';
            yield* util.say(`  update ${last.at ?? '?'} ${last.result ?? '?'}${err} (${last.commit ?? ''})${later}`);
          }
          const d = yield* dependencies.read(cfg);
          s.dependencies = { ...d, line: deps.line(d) };
          yield* util.say(`  dependencies: ${s.dependencies.line}`);
          s.jobs = yield* queues.hostJobs();
          for (const j of s.jobs ?? []) yield* util.say(`  job ${jobLine(j)}`);
          s.companion_templates = yield* util.loadObject(template.statePath(cfg));
          for (const line of yield* companions.summary(cfg)) yield* util.say(`  companion ${line}`);
          s.old_docket = yield* collect.oldDocket(cfg);
          for (const o of s.old_docket) {
            yield* util.say(`  ${o.agent}: old Docket files, safe to delete: ${o.paths.join(' ')}`);
          }
          return s;
        }),
    };
  }

  static layer: Layer.Layer<
    StatusCommand,
    never,
    | Util
    | StatusCollectService
    | StacksQueuesService
    | PrivilegesService
    | StorageDisksService
    | StorageConvertService
    | HostAgentStateService
    | UpdatesRecordsService
    | DepsService
    | CompanionsStateService
  > = Layer.effect(
    StatusCommand,
    Effect.gen(function* made() {
      return StatusCommand.of(
        StatusCommand.make(
          yield* Util,
          yield* StatusCollectService,
          yield* StacksQueuesService,
          yield* PrivilegesService,
          yield* StorageDisksService,
          yield* StorageConvertService,
          yield* HostAgentStateService,
          yield* UpdatesRecordsService,
          yield* DepsService,
          yield* CompanionsStateService,
        ),
      );
    }),
  );
}
