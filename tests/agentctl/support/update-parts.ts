// The update's services over a fake host: the real ones, each over the other features' services a test names (what it
// leaves out is never called), and the command over them.
import { Effect } from 'effect';
import { Steps, type StepsApi } from '#agentctl/src/core/steps.ts';
import { Treehash, type TreehashApi } from '#agentctl/src/core/treehash.ts';
import type { UtilApi } from '#agentctl/src/core/util.ts';
import { Verified, type VerifiedApi } from '#agentctl/src/core/verified.ts';
import type { ApplyCommand } from '#agentctl/src/features/apply/command.ts';
import type { CodeIndexService } from '#agentctl/src/features/code-index/index.ts';
import type { CompanionsTemplateService } from '#agentctl/src/features/companions/index.ts';
import type { DepsService } from '#agentctl/src/features/deps/index.ts';
import type { HostAgentStateService } from '#agentctl/src/features/host-agent/index.ts';
import type { PrivilegesService } from '#agentctl/src/features/privileges/index.ts';
import type { SafeguardsStoragegcService } from '#agentctl/src/features/safeguards/index.ts';
import type { SetupInstallService } from '#agentctl/src/features/setup/index.ts';
import {
  StacksBuilderService,
  StacksCoolifyService,
  StacksDeployService,
  StacksHealthService,
  StacksImagesService,
  StacksLayoutService,
  StacksPinsService,
  StacksRenderService,
} from '#agentctl/src/features/stacks/index.ts';
import { UpdatesAgentreloadService } from '#agentctl/src/features/updates/agentreload.service.ts';
import { UpdatesCodekeyService } from '#agentctl/src/features/updates/codekey.service.ts';
import { UpdatesCommand } from '#agentctl/src/features/updates/command.ts';
import type { UpdatesHostService } from '#agentctl/src/features/updates/host.service.ts';
import { UpdatesOverlayService } from '#agentctl/src/features/updates/overlay.service.ts';
import { UpdatesRecordsService } from '#agentctl/src/features/updates/record.service.ts';
import { UpdatesReloadService } from '#agentctl/src/features/updates/reload.service.ts';
import { UpdatesRolloutService } from '#agentctl/src/features/updates/rollout.service.ts';
import { UpdatesSafeupdateService, type Probe } from '#agentctl/src/features/updates/safeupdate.service.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

export interface UpdatesParts {
  util?: Partial<UtilApi>;
  verified?: Partial<VerifiedApi>;
  treehash?: Partial<TreehashApi>;
  steps?: StepsApi;
  deploy?: Partial<typeof StacksDeployService.Service>;
  health?: Partial<typeof StacksHealthService.Service>;
  images?: Partial<typeof StacksImagesService.Service>;
  pins?: Partial<typeof StacksPinsService.Service>;
  layout?: Partial<typeof StacksLayoutService.Service>;
  render?: Partial<typeof StacksRenderService.Service>;
  apply?: Partial<typeof ApplyCommand.Service>;
  releases?: string; // the folder the launcher builds releases in
  probe?: Probe; // what heavy work looks at
  safe?: Partial<typeof UpdatesSafeupdateService.Service>;
  reload?: Partial<typeof UpdatesReloadService.Service>;
  rollout?: Partial<typeof UpdatesRolloutService.Service>;
  overlay?: Partial<typeof UpdatesOverlayService.Service>;
  host?: Partial<typeof UpdatesHostService.Service>;
  index?: Partial<typeof CodeIndexService.Service>;
  deps?: Partial<typeof DepsService.Service>;
  hostAgent?: Partial<typeof HostAgentStateService.Service>;
  install?: Partial<typeof SetupInstallService.Service>;
  storagegc?: Partial<typeof SafeguardsStoragegcService.Service>;
  template?: Partial<typeof CompanionsTemplateService.Service>;
  privileges?: Partial<typeof PrivilegesService.Service>;
}

// The stacks' own services over one util: for a test that lets them answer from the fake host.
export function stacksOver(util: UtilApi) {
  const treehash = Treehash.make();
  const pins = StacksPinsService.make(util);
  const builder = StacksBuilderService.make(util);
  const coolify = StacksCoolifyService.make(util);
  const layout = StacksLayoutService.make(util);
  const images = StacksImagesService.make(util, Steps.make(false), treehash, pins, builder);
  const deploy = StacksDeployService.make(util, coolify, images);
  const render = StacksRenderService.make(util, pins);
  const health = StacksHealthService.make(util, Steps.make(false), deploy, render);
  return { treehash, pins, builder, coolify, layout, images, deploy, render, health };
}

export function updatesWith(parts: UpdatesParts = {}) {
  const util = utilWith(parts.util);
  const treehash: TreehashApi = { ...Treehash.make(), ...parts.treehash };
  const steps = parts.steps ?? Steps.make(false);
  const deploy = (parts.deploy ?? {}) as typeof StacksDeployService.Service;
  const health = (parts.health ?? {}) as typeof StacksHealthService.Service;
  const images = (parts.images ?? {}) as typeof StacksImagesService.Service;
  const pins = (parts.pins ?? {}) as typeof StacksPinsService.Service;
  const layout = (parts.layout ?? {}) as typeof StacksLayoutService.Service;
  const render = (parts.render ?? {}) as typeof StacksRenderService.Service;
  const codekey = UpdatesCodekeyService.make(treehash);
  const agentreload = UpdatesAgentreloadService.make(util, treehash, { deploy, layout }, codekey);
  const safe = {
    ...UpdatesSafeupdateService.make(util, { deploy, health, layout, render }, parts.releases, parts.probe),
    ...parts.safe,
  };
  const reload = {
    ...UpdatesReloadService.make(util, steps, { deploy, layout }, codekey, agentreload),
    ...parts.reload,
  };
  const rollout = {
    ...UpdatesRolloutService.make(util, { deploy, health, images, pins, render }),
    ...parts.rollout,
  };
  const overlay = { ...UpdatesOverlayService.make(util), ...parts.overlay };
  const records = UpdatesRecordsService.make(util);
  const host = { runDepsUpgrade: () => Effect.void, ...parts.host };
  const command = UpdatesCommand.make({
    util,
    verified: { ...Verified.make(util), ...parts.verified },
    treehash,
    steps,
    apply: (parts.apply ?? {}) as typeof ApplyCommand.Service,
    deploy,
    health,
    images,
    pins,
    renderSvc: render,
    safe,
    reload,
    rollout,
    overlay,
    records,
    host,
    index: (parts.index ?? {}) as typeof CodeIndexService.Service,
    depsSvc: {
      read: () => Effect.succeed({ checked_at: null, upgraded: 0, held: [] }),
      ...parts.deps,
    } as typeof DepsService.Service,
    hostAgent: (parts.hostAgent ?? {}) as typeof HostAgentStateService.Service,
    install: (parts.install ?? {}) as typeof SetupInstallService.Service,
    storagegc: (parts.storagegc ?? {}) as typeof SafeguardsStoragegcService.Service,
    template: (parts.template ?? {}) as typeof CompanionsTemplateService.Service,
    privileges: {
      exec: () => Effect.die(new Error('exec: a test names what a re-run does')),
      ...parts.privileges,
    } as typeof PrivilegesService.Service,
    makeSteps: () => steps,
    shown: new WeakSet<object>(),
  });
  return { util, treehash, steps, codekey, agentreload, safe, reload, rollout, overlay, records, command };
}
