// The saved setup on disk. It holds the token, so the folder is 0700 and the file 0600 from its creation.
import { readJson, writeSecretEffect } from '@agentlab/platform/files';
import { chmod, mkdir, rm } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { ConfigBroken } from './errors.ts';
import { ConfigSchema, SavedConfig, upgraded, type Config } from './utils/config.ts';
import { configDir, configFile } from './utils/paths.ts';

export class ConfigStore extends Context.Service<
  ConfigStore,
  {
    // nothing saved reads as no setup; a broken file is an error, not a silent new setup
    readonly load: (dir?: string) => Effect.Effect<Config | undefined, ConfigBroken | FsError>;
    // refuses what it could not read back
    readonly save: (config: Config, dir?: string) => Effect.Effect<void, ConfigBroken | FsError>;
    readonly forget: (dir?: string) => Effect.Effect<void, FsError>;
  }
>()('agentlab/local/ConfigStore', {
  make: Effect.sync(() => {
    const save = (config: Config, dir = configDir()): Effect.Effect<void, ConfigBroken | FsError> =>
      Effect.gen(function* saving() {
        yield* mkdir(dir, { recursive: true, mode: 0o700 });
        if (process.platform !== 'win32') yield* chmod(dir, 0o700);
        const text = yield* Effect.try({
          try: () => JSON.stringify(ConfigSchema.parse(config), null, 2),
          catch: (error) => new ConfigBroken({ message: errorText(error) }),
        });
        yield* writeSecretEffect(configFile(dir), text);
      });

    return {
      load: (dir = configDir()) =>
        Effect.gen(function* loading() {
          const read = yield* Effect.try({
            try: () => readJson(configFile(dir), SavedConfig),
            catch: (error) => new ConfigBroken({ message: errorText(error) }),
          });
          if (!read) return undefined;
          const { config, moved } = upgraded(read);
          if (moved) yield* save(config, dir);
          return config;
        }),
      save,
      forget: (dir = configDir()) => rm(dir, { recursive: true, force: true }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
