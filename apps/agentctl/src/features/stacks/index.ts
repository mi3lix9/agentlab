import { Layer } from 'effect';
import { StacksBuilderService } from './builder.service.ts';
import { StacksChannelsService } from './channels.service.ts';
import { StacksCommandsService } from './commands.service.ts';
import { StacksCoolifyService, type CoolifyApi } from './coolify.service.ts';
import { StacksDeployService, type SettleOptions } from './deploy.service.ts';
import { StacksHealthService } from './health.service.ts';
import { StacksImagesService } from './images.service.ts';
import { StacksLayoutService } from './layout.service.ts';
import { StacksPinsService } from './pins.service.ts';
import { StacksQueueFoldersService } from './queuefolders.service.ts';
import { StacksQueuesService } from './queues.service.ts';
import { StacksReleaseService } from './release.service.ts';
import { StacksRenderService } from './render.service.ts';

export {
  StacksBuilderService,
  StacksChannelsService,
  StacksCommandsService,
  StacksCoolifyService,
  StacksDeployService,
  StacksHealthService,
  StacksImagesService,
  StacksLayoutService,
  StacksPinsService,
  StacksQueueFoldersService,
  StacksQueuesService,
  StacksReleaseService,
  StacksRenderService,
};
export type { CoolifyApi, SettleOptions };
export type { StacksBuilder } from './builder.service.ts';
export type { StacksChannels } from './channels.service.ts';
export type { StacksCommands } from './commands.service.ts';
export type { StacksCoolify } from './coolify.service.ts';
export type { StacksDeploy } from './deploy.service.ts';
export type { StacksHealth } from './health.service.ts';
export type { StacksImages } from './images.service.ts';
export type { StacksLayout } from './layout.service.ts';
export type { StacksPins } from './pins.service.ts';
export type { StacksQueueFolders } from './queuefolders.service.ts';
export type { StacksQueues } from './queues.service.ts';
export type { StacksRelease } from './release.service.ts';
export type { StacksRender } from './render.service.ts';
export { GPU_DEVICE } from './utils/compose.ts';
export { type StackKind } from './utils/coolify.ts';
export { Checks, type Check } from './utils/health.ts';
export { HOST_QUEUE, HOST_QUEUE_SOCKET } from './utils/queues.ts';
export { buildArgs, codeIndexVersion, names } from './utils/pins.ts';
export { DOCKET_STACK } from './utils/render.ts';

// the pure parts of each stack's files, by the name callers use (what touches the machine is on the services)
export * as channels from './utils/channels.ts';
export * as coolify from './utils/coolify.ts';
export * as deploy from './utils/deploy.ts';
export * as images from './utils/images.ts';
export * as pins from './utils/pins.ts';
export * as queues from './utils/queues.ts';
export * as release from './utils/layout.ts';
export * as render from './utils/render.ts';

// every service of the feature, each wired to those it needs (left to provide: Util, Treehash, Steps)
const leaves = Layer.mergeAll(
  StacksPinsService.layer,
  StacksBuilderService.layer,
  StacksCoolifyService.layer,
  StacksLayoutService.layer,
  StacksQueuesService.layer,
  StacksQueueFoldersService.layer,
  StacksChannelsService.layer,
  StacksCommandsService.layer,
);
const withImages = StacksImagesService.layer.pipe(Layer.provideMerge(leaves));
const withRelease = StacksReleaseService.layer.pipe(Layer.provideMerge(withImages));
const withDeploy = StacksDeployService.layer.pipe(Layer.provideMerge(withRelease));
const withRender = StacksRenderService.layer.pipe(Layer.provideMerge(withDeploy));
export const StacksLayer = StacksHealthService.layer.pipe(Layer.provideMerge(withRender));
