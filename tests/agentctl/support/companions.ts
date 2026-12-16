// The companions' services over a fake host: the real ones with the parts a test names replaced (what it leaves out of the
// other features' services is never called).
import type { UtilApi } from '#agentctl/src/core/util.ts';
import { Steps } from '#agentctl/src/core/steps.ts';
import { Treehash, type TreehashApi } from '#agentctl/src/core/treehash.ts';
import { AgentsFolderService } from '#agentctl/src/features/agents/index.ts';
import { CompanionsArchiveService } from '#agentctl/src/features/companions/archive.service.ts';
import { CompanionsBuildService, type CompanionsBuild } from '#agentctl/src/features/companions/build.service.ts';
import {
  CompanionsCheckoutService,
  type CompanionsCheckout,
} from '#agentctl/src/features/companions/checkout.service.ts';
import { CompanionsRunService, type CompanionsRun } from '#agentctl/src/features/companions/run.service.ts';
import { CompanionsStateService, type CompanionsState } from '#agentctl/src/features/companions/state.service.ts';
import { CompanionsTemplateService } from '#agentctl/src/features/companions/template.service.ts';
import {
  StacksImagesService,
  type StacksBuilder,
  type StacksDeploy,
  type StacksPins,
} from '#agentctl/src/features/stacks/index.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

export interface CompanionsParts {
  util?: Partial<UtilApi>;
  treehash?: Partial<TreehashApi>;
  deploy?: Partial<StacksDeploy>;
  build?: Partial<CompanionsBuild>;
  checkouts?: Partial<CompanionsCheckout>;
  run?: Partial<CompanionsRun>;
  state?: Partial<CompanionsState>;
  views?: string;
}

export function companionsWith(parts: CompanionsParts = {}) {
  const util = utilWith(parts.util);
  const treehash: TreehashApi = { ...Treehash.make(), ...parts.treehash };
  // the images are asked only for the packages a template is made of
  const images = StacksImagesService.make(util, Steps.make(false), treehash, {} as StacksPins, {} as StacksBuilder);
  const deploy = (parts.deploy ?? {}) as StacksDeploy;
  const build: CompanionsBuild = { ...CompanionsBuildService.make(util, treehash, images), ...parts.build };
  const state: CompanionsState = {
    ...CompanionsStateService.make(util, AgentsFolderService.make(util)),
    ...parts.state,
  };
  const checkouts: CompanionsCheckout = {
    ...CompanionsCheckoutService.make(util, build, parts.views),
    ...parts.checkouts,
  };
  const run: CompanionsRun = { ...CompanionsRunService.make(util, deploy, state), ...parts.run };
  const template = CompanionsTemplateService.make(util, build, checkouts, state, run);
  const archives = CompanionsArchiveService.make(util);
  return { util, build, state, checkouts, run, template, archives };
}
