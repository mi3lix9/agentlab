// The files feature: people's uploads and the images of issues imported from Linear, kept on disk and served only to
// whoever can read a board that shows them.
import { Effect, Layer } from 'effect';
import { BoardsGoneService } from '@/features/boards/index.ts';
import { LinearKeysService } from '@/features/linear/index.ts';
import { FilesController } from './controller.ts';
import { FilesService } from './service.ts';

// What the files need from the process: the database, the Docket base, a FilesConfig (the files folder, the cache's
// cap, the fetch for Linear's upload host), and the boards, issues and Linear (client, keys) services.
export const FilesLayer = Layer.mergeAll(FilesService.layer, FilesController.layer);

// The port the boards declare, as the files fill it: a deleted board's files, and its Linear key beside them.
export const FilesPortsLayer = Layer.effect(
  BoardsGoneService,
  Effect.gen(function* gone() {
    const files = yield* FilesService;
    const keys = yield* LinearKeysService;
    return BoardsGoneService.make({ forget: (board) => Effect.andThen(files.forgetBoard(board), keys.dropKey(board)) });
  }),
).pipe(Layer.provide(FilesService.layer));

export { FilesController } from './controller.ts';
export { FileForbidden, FileNotFound, FileRefused, FileTooLarge, FileUnreachable, FileUnsupported } from './errors.ts';
export { FilesLinearClient } from './linear.client.ts';
export { FilesRepository } from './repository.ts';
export { FilesService } from './service.ts';
export { FilesConfig, type FilesSettings } from './utils/config.ts';
export { LINEAR_FILE_MAX } from './utils/linear.ts';
export { attachmentPath, CACHE_MAX } from './utils/paths.ts';
export { fileHeaders, type Served } from './utils/serve.ts';
export { safeName, sniff } from './utils/sniff.ts';
export type { Cached, Upload, UploadInput } from './utils/types.ts';
