// Doctor's services over a fake host: the real ones with the parts a test names replaced (the rest answers as a bare
// machine does, so name what the check reads). What a test leaves out of the stacks' services is never called.
import { Effect } from 'effect';
import { Lock, type LockApi } from '#agentctl/src/core/lock.ts';
import type { UtilApi } from '#agentctl/src/core/util.ts';
import { Verified } from '#agentctl/src/core/verified.ts';
import type { ApplyCommand } from '#agentctl/src/features/apply/command.ts';
import { BackupsSetsService, type BackupsSets } from '#agentctl/src/features/backups/index.ts';
import type { CodeIndex } from '#agentctl/src/features/code-index/index.ts';
import type { CompanionsState } from '#agentctl/src/features/companions/index.ts';
import { DepsService, type Deps } from '#agentctl/src/features/deps/index.ts';
import { DoctorCommand } from '#agentctl/src/features/doctor/command.ts';
import { DoctorHostService } from '#agentctl/src/features/doctor/host.service.ts';
import { DoctorNetworkService } from '#agentctl/src/features/doctor/network.service.ts';
import { DoctorProbeService, type DoctorProbe } from '#agentctl/src/features/doctor/probe.service.ts';
import { DoctorSafeguardsService } from '#agentctl/src/features/doctor/safeguards.service.ts';
import { DoctorStacksService } from '#agentctl/src/features/doctor/stacks.service.ts';
import { DoctorStorageService } from '#agentctl/src/features/doctor/storage.service.ts';
import { DoctorWslService } from '#agentctl/src/features/doctor/wsl.service.ts';
import type { HostAgentChecks } from '#agentctl/src/features/host-agent/index.ts';
import {
  SafeguardsWslhostService,
  type SafeguardsWslhost,
  type WslHost,
} from '#agentctl/src/features/safeguards/index.ts';
import type { SetupPreflight, SetupReadiness } from '#agentctl/src/features/setup/index.ts';
import {
  StacksPinsService,
  StacksRenderService,
  type StacksCoolifyService,
  type StacksDeployService,
  type StacksHealthService,
  type StacksQueuesService,
} from '#agentctl/src/features/stacks/index.ts';
import {
  StorageConvertService,
  StorageDiskimagesService,
  StorageDisksService,
  StorageEventsService,
  type StorageConvert,
  type StorageDiskimages,
  type StorageDisks,
  type StoragePoolfolders,
} from '#agentctl/src/features/storage/index.ts';
import type { UpdatesCommand } from '#agentctl/src/features/updates/command.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { networkWith, type NetworkParts } from '#tests/agentctl/support/network.ts';

export interface DoctorParts {
  util?: Partial<UtilApi>;
  probe?: Partial<DoctorProbe>;
  lock?: Partial<LockApi>;
  deploy?: Partial<typeof StacksDeployService.Service>;
  pins?: Partial<typeof StacksPinsService.Service>;
  queues?: Partial<typeof StacksQueuesService.Service>;
  coolify?: Partial<typeof StacksCoolifyService.Service>;
  health?: Partial<typeof StacksHealthService.Service>;
  apply?: Partial<typeof ApplyCommand.Service>;
  updates?: Partial<typeof UpdatesCommand.Service>;
  // what the WSL host answers (a bare machine by default), and the WSL service's own methods over it
  wslHost?: Partial<WslHost>;
  wslhost?: Partial<SafeguardsWslhost>;
  disks?: Partial<StorageDisks>;
  images?: Partial<StorageDiskimages>;
  convert?: Partial<StorageConvert>;
  sets?: Partial<BackupsSets>;
  preflight?: Partial<SetupPreflight>;
  readiness?: Partial<SetupReadiness>;
  deps?: Partial<Deps>;
  companions?: Partial<CompanionsState>;
  hostAgent?: Partial<HostAgentChecks>;
  pool?: Partial<StoragePoolfolders>;
  codeIndex?: Partial<CodeIndex>;
  network?: NetworkParts;
}

// a machine that is not WSL: nothing runs, nothing is written
const bareWsl: WslHost = {
  isWsl: Effect.succeed(false),
  canRun: () => Effect.succeed(false),
  mnt: Effect.succeed('/mnt'),
  write: () => Effect.void,
  initDistro: Effect.succeed(''),
  rootDisk: Effect.succeed(null),
  trim: Effect.void,
  ps: () => Effect.succeed<[number, string]>([1, '']),
};

const nothing = (): Effect.Effect<void> => Effect.void;

export function doctorWith(parts: DoctorParts = {}) {
  const util = utilWith(parts.util);
  const deploy = (parts.deploy ?? {}) as typeof StacksDeployService.Service;
  const pins = (parts.pins ?? {}) as typeof StacksPinsService.Service;
  const health = (parts.health ?? {}) as typeof StacksHealthService.Service;
  const wslhost: SafeguardsWslhost = {
    ...SafeguardsWslhostService.make(
      util,
      Verified.make(util),
      { ...bareWsl, ...parts.wslHost },
      { diff: () => Effect.succeed('') }, // doctor never shows a dry run's diff
    ),
    ...parts.wslhost,
  };
  const disks: StorageDisks = { ...StorageDisksService.make(util, deploy), ...parts.disks };
  const events = StorageEventsService.make();
  const images: StorageDiskimages = { ...StorageDiskimagesService.make(util, disks, events), ...parts.images };
  const convert: StorageConvert = { ...StorageConvertService.make(util, disks, events), ...parts.convert };
  const sets: BackupsSets = { ...BackupsSetsService.make(util), ...parts.sets };
  const preflight: SetupPreflight = {
    candidate: () => Effect.succeed(true),
    missingBase: () => Effect.succeed([]),
    jre: () => Effect.succeed(''),
    problems: () => Effect.succeed([]),
    ...parts.preflight,
  };
  // the machine's network and Docker checks answer nothing unless a test names them
  const readiness: SetupReadiness = {
    inspect: () => Effect.succeed([]),
    check: () => Effect.void,
    settle: () => Effect.void,
    ...parts.readiness,
  };
  const deps: Deps = { ...DepsService.make(util, StacksPinsService.make(util)), ...parts.deps };
  const companions = { status: () => Effect.succeed(null), ...parts.companions } as CompanionsState;
  const hostAgent = { checks: nothing, ...parts.hostAgent } as HostAgentChecks;
  const pool = { checks: nothing, ...parts.pool } as StoragePoolfolders;
  const codeIndex = { checks: nothing, ...parts.codeIndex } as CodeIndex;
  const net = networkWith({ util: parts.util ?? {}, ...parts.network });

  const probe: DoctorProbe = { ...DoctorProbeService.make(util, wslhost, disks), ...parts.probe };
  const wsl = DoctorWslService.make(util, wslhost);
  const storage = DoctorStorageService.make(util, probe, disks, images, convert, sets);
  const host = DoctorHostService.make(
    util,
    probe,
    wsl,
    storage,
    preflight,
    readiness,
    StacksRenderService.make(util, StacksPinsService.make(util)),
  );
  const safeguards = DoctorSafeguardsService.make(util, probe, { ...Lock.make(), ...parts.lock }, deps);
  const network = DoctorNetworkService.make(util, probe, deploy, pins, net.api, net.permissions, net.setup, net.checks);
  const stacks = DoctorStacksService.make(
    util,
    probe,
    deploy,
    (parts.queues ?? {}) as typeof StacksQueuesService.Service,
    (parts.coolify ?? {}) as typeof StacksCoolifyService.Service,
    companions,
  );
  const command = DoctorCommand.make(
    util,
    probe,
    host,
    storage,
    safeguards,
    network,
    stacks,
    deploy,
    health,
    (parts.apply ?? {}) as typeof ApplyCommand.Service,
    (parts.updates ?? {}) as typeof UpdatesCommand.Service,
    hostAgent,
    pool,
    codeIndex,
  );
  return { util, probe, wsl, wslhost, storage, host, safeguards, network, stacks, command, net };
}
