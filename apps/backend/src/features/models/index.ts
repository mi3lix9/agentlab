// The models feature: what each model tier runs on for this agent, derived from T3 (@agentlab/t3), the owner's model
// settings (Token efficiency mode, what each kind of work uses, pinned tiers), and the agent's instructions kept in step.
import { Layer } from 'effect';
import { ModelsController } from './controller.ts';
import { ModelsFilesService, type ModelsPaths } from './files.service.ts';
import { ModelsJobs } from './jobs.ts';
import { ModelsNotesService } from './notes.service.ts';
import { ModelsService } from './service.ts';
import { ModelsT3Service } from './t3.service.ts';

// What the models need from the app: T3. `paths` the files they read and write (none: no file), `refreshNotes` how the
// agent's notes are rewritten.
export const ModelsLayer = (paths: ModelsPaths, refreshNotes: () => Promise<void>) =>
  Layer.mergeAll(ModelsService.layer, ModelsController.layer.pipe(Layer.provide(ModelsService.layer))).pipe(
    Layer.provide(Layer.mergeAll(ModelsFilesService.layer(paths), ModelsNotesService.layer(refreshNotes))),
  );

// The agent's: its model settings and notes files, and T3 from its context (which also gives the T3 client the other
// services take).
export const ModelsLive = Layer.mergeAll(ModelsController.layer, ModelsJobs.layer).pipe(
  Layer.provideMerge(ModelsService.layer),
  Layer.provideMerge(Layer.mergeAll(ModelsFilesService.live, ModelsNotesService.live, ModelsT3Service.clientLayer)),
);

export { ModelsFilesService, type ModelsPaths } from './files.service.ts';
export { ModelsJobs } from './jobs.ts';
export { readSettings } from './utils/settings.ts';
export { ModelsNotesService } from './notes.service.ts';
export { ModelsService } from './service.ts';
export { ModelsController } from './controller.ts';
export { ModelsT3Service } from './t3.service.ts';
