// `agentctl setup`, `init`, `install` and the host checks. The setup command (command.ts) runs the services in order;
// main.ts imports it by path (doctor and apply import this index, so the index cannot import the command).
import { Layer } from 'effect';
import { SetupAskService } from './ask.service.ts';
import { SetupInitService } from './init.service.ts';
import { SetupInstallService } from './install.service.ts';
import { SetupPreflightService } from './preflight.service.ts';
import { SetupReadinessService } from './readiness.service.ts';

// The services of setup (the command is built over them); needs the core and the stacks.
export const SetupLayer = Layer.mergeAll(SetupAskService.layer, SetupInitService.layer).pipe(
  Layer.provideMerge(SetupInstallService.layer),
  Layer.provideMerge(SetupReadinessService.layer),
  Layer.provideMerge(SetupPreflightService.layer),
);

export { SetupAskService, type SetupAsk } from './ask.service.ts';
export { SetupInitService, type SetupInit } from './init.service.ts';
export { SetupInstallService, type SetupInstall } from './install.service.ts';
export { SetupPreflightService, type SetupPreflight } from './preflight.service.ts';
export { SetupReadinessService, type SetupReadiness } from './readiness.service.ts';
export * as init from './utils/init.ts';
export * as install from './utils/install.ts';
export * as preflight from './utils/preflight.ts';
export * as readiness from './utils/readiness.ts';
export { BUN, HOST_VALKEY, RELEASE, stepEnv, stepVars } from './utils/install.ts';
export { GROUP, type EditResult, type InitResult } from './utils/init.ts';
export { REACH, type Flags } from './utils/setup.ts';
export type { Problem } from './utils/preflight.ts';
export type { Finding } from './utils/readiness.ts';
