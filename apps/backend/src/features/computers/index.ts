// The computers feature: the computers agents use through agentlab-local. The sheet that pairs one, and the relay a
// computer pairs and reports to and the agent's connector reaches it through.
import { Layer } from 'effect';
import { ComputersController } from './controller.ts';
import { ComputersFilesService } from './files.service.ts';
import { ComputersService, type ComputersOptions } from './service.ts';

// The computers over <data>/computers, with the relay's controller; `options` are the clock and, in tests, the fetch.
export const ComputersLayer = (data: string, options: ComputersOptions = {}) =>
  ComputersController.layer.pipe(
    Layer.provideMerge(ComputersService.layer(options)),
    Layer.provide(ComputersFilesService.layer(data)),
  );

export { ComputersController } from './controller.ts';
export { ComputersFilesService } from './files.service.ts';
export { ComputersService, type ComputersApi, type ComputersOptions } from './service.ts';
