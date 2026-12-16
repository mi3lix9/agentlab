// The stacks' own services over one util: for a test that lets them answer from the fake host.
import { Steps } from '#agentctl/src/core/steps.ts';
import { Treehash } from '#agentctl/src/core/treehash.ts';
import type { UtilApi } from '#agentctl/src/core/util.ts';
import {
  StacksBuilderService,
  StacksChannelsService,
  StacksCoolifyService,
  StacksDeployService,
  StacksHealthService,
  StacksImagesService,
  StacksLayoutService,
  StacksPinsService,
  StacksQueueFoldersService,
  StacksQueuesService,
  StacksRenderService,
} from '#agentctl/src/features/stacks/index.ts';

export function stacksOver(util: UtilApi) {
  const treehash = Treehash.make();
  const pins = StacksPinsService.make(util);
  const builder = StacksBuilderService.make(util);
  const coolify = StacksCoolifyService.make(util);
  const layout = StacksLayoutService.make(util);
  const queues = StacksQueuesService.make(util);
  const queueFolders = StacksQueueFoldersService.make(util);
  const channels = StacksChannelsService.make(util);
  const images = StacksImagesService.make(util, Steps.make(false), treehash, pins, builder);
  const deploy = StacksDeployService.make(util, coolify, images);
  const render = StacksRenderService.make(util, pins);
  const health = StacksHealthService.make(util, Steps.make(false), deploy, render);
  return { treehash, pins, builder, coolify, layout, queues, queueFolders, channels, images, deploy, render, health };
}
