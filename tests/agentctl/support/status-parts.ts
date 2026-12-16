// Status over a fake host: the real services with the other features' services a test names (what it leaves out is
// never called).
import { Effect } from 'effect';
import type { UtilApi } from '#agentctl/src/core/util.ts';
import { AgentsFolderService } from '#agentctl/src/features/agents/index.ts';
import type { CompanionsStateService } from '#agentctl/src/features/companions/index.ts';
import type { DepsService } from '#agentctl/src/features/deps/index.ts';
import type { HostAgentStateService } from '#agentctl/src/features/host-agent/index.ts';
import type { PrivilegesService } from '#agentctl/src/features/privileges/index.ts';
import type { StacksDeployService, StacksQueuesService } from '#agentctl/src/features/stacks/index.ts';
import type { StorageConvertService, StorageDisksService } from '#agentctl/src/features/storage/index.ts';
import { StatusCollectService, type StatusCollect } from '#agentctl/src/features/status/collect.service.ts';
import { StatusCommand } from '#agentctl/src/features/status/command.ts';
import type { UpdatesRecordsService } from '#agentctl/src/features/updates/index.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

export interface StatusParts {
  util?: Partial<UtilApi>;
  deploy?: Partial<typeof StacksDeployService.Service>;
  queues?: Partial<typeof StacksQueuesService.Service>;
  collect?: Partial<StatusCollect>;
  disks?: Partial<typeof StorageDisksService.Service>;
  convert?: Partial<typeof StorageConvertService.Service>;
  folders?: Partial<typeof AgentsFolderService.Service>;
  companionState?: Partial<typeof CompanionsStateService.Service>;
  privileges?: Partial<typeof PrivilegesService.Service>;
  hostAgent?: Partial<typeof HostAgentStateService.Service>;
  records?: Partial<typeof UpdatesRecordsService.Service>;
  deps?: Partial<typeof DepsService.Service>;
}

export function statusWith(parts: StatusParts = {}) {
  const util = utilWith(parts.util);
  const deploy = (parts.deploy ?? {}) as typeof StacksDeployService.Service;
  const queues = (parts.queues ?? {}) as typeof StacksQueuesService.Service;
  const disks = (parts.disks ?? {}) as typeof StorageDisksService.Service;
  const convert = (parts.convert ?? {}) as typeof StorageConvertService.Service;
  const folders = { ...AgentsFolderService.make(util), ...parts.folders };
  const companionState = (parts.companionState ?? {}) as typeof CompanionsStateService.Service;
  const collect: StatusCollect = {
    ...StatusCollectService.make(util, deploy, disks, convert, folders, companionState),
    ...parts.collect,
  };
  const command = StatusCommand.make(
    util,
    collect,
    queues,
    { dockerOk: Effect.succeed(true), ...parts.privileges } as typeof PrivilegesService.Service,
    disks,
    convert,
    (parts.hostAgent ?? {}) as typeof HostAgentStateService.Service,
    (parts.records ?? {}) as typeof UpdatesRecordsService.Service,
    (parts.deps ?? {}) as typeof DepsService.Service,
    companionState,
  );
  return { util, collect, command };
}
