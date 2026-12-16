// What the files are kept and fetched with: the service's files folder, how many bytes of Linear files its cache keeps,
// and the fetch that reaches Linear's upload host (the global one when unset; tests put a fake host behind it).
import { Context, Layer } from 'effect';
import { CACHE_MAX } from './paths.ts';

export interface FilesSettings {
  readonly dir: string;
  readonly cacheMax: number;
  readonly fetch?: typeof fetch | undefined;
}

export class FilesConfig extends Context.Service<FilesConfig, FilesSettings>()('agentlab/files/FilesConfig') {
  static layer(dir: string, cacheMax = CACHE_MAX, fetcher?: typeof fetch): Layer.Layer<FilesConfig> {
    return Layer.succeed(FilesConfig, { dir, cacheMax, fetch: fetcher });
  }
}
