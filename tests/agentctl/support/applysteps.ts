// The services of apply over a util a test names: the real folders, keys and files, with the services of the other
// features they call replaced by what a test hands in (the real gate and disks over the same util; no template, no
// HTTPS step unless named).
import { Effect } from 'effect';
import type { UtilApi } from '#agentctl/src/core/util.ts';
import { AgentsFolderService } from '#agentctl/src/features/agents/folder.service.ts';
import { ApplyFilesService } from '#agentctl/src/features/apply/files.service.ts';
import { ApplyHostService } from '#agentctl/src/features/apply/host.service.ts';
import { ApplyKeysService } from '#agentctl/src/features/apply/keys.service.ts';
import type { CompanionsBuild } from '#agentctl/src/features/companions/index.ts';
import { NetworkGateService, type NetworkSetup } from '#agentctl/src/features/network/index.ts';
import type { StorageDisks } from '#agentctl/src/features/storage/index.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { disksWith } from '#tests/agentctl/support/storage.ts';

export interface ApplyParts {
  build?: Partial<CompanionsBuild>;
  disks?: StorageDisks;
  setup?: Partial<NetworkSetup>;
}

export function applyWith(util: UtilApi = utilWith(), parts: ApplyParts = {}) {
  const folders = AgentsFolderService.make(util);
  const keys = ApplyKeysService.make(util, folders);
  const build = { writeTemplate: () => Effect.void, version: () => Effect.succeed('test'), ...parts.build };
  const files = ApplyFilesService.make(
    util,
    keys,
    folders,
    NetworkGateService.make(util),
    build as CompanionsBuild,
    parts.disks ?? disksWith(util),
  );
  const host = ApplyHostService.make(util, { finishHttps: () => Effect.void, ...parts.setup } as NetworkSetup);
  return { folders, keys, files, host };
}
