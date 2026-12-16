// Companions and their template. The companion command (command.ts) creates and removes them; main.ts imports it by
// path (apply imports this index, so the index cannot import the command).
import { Layer } from 'effect';
import { CompanionsArchiveService } from './archive.service.ts';
import { CompanionsBuildService } from './build.service.ts';
import { CompanionsCheckoutService } from './checkout.service.ts';
import { CompanionsRunService } from './run.service.ts';
import { CompanionsStateService } from './state.service.ts';
import { CompanionsTemplateService } from './template.service.ts';

const leaves = Layer.mergeAll(
  CompanionsBuildService.layer,
  CompanionsStateService.layer,
  CompanionsArchiveService.layer,
);
const withCheckout = CompanionsCheckoutService.layer.pipe(Layer.provideMerge(leaves));
const withRun = CompanionsRunService.layer.pipe(Layer.provideMerge(withCheckout));

// The services of the companions; needs the core, the stacks and the agents' folders.
export const CompanionsLayer = CompanionsTemplateService.layer.pipe(Layer.provideMerge(withRun));

export { CompanionsArchiveService, type CompanionsArchive } from './archive.service.ts';
export { CompanionsBuildService, type CompanionsBuild } from './build.service.ts';
export { CompanionsCheckoutService, type CompanionsCheckout } from './checkout.service.ts';
export { CompanionsRunService, type CompanionsRun } from './run.service.ts';
export { CompanionsStateService, type CompanionsState } from './state.service.ts';
export { CompanionsTemplateService, type CompanionsTemplate } from './template.service.ts';
export type { Checkout, Inside, Scratch } from './utils/checkout.ts';
export * as template from './utils/template.ts';
export { PREBUILT, type Outcome, type Parts, type Result } from './utils/template.ts';
