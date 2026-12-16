// Where a board's Linear key is kept: one 0600 file per board in the service's secrets folder (linear/<board>.key). The
// key never reaches the database, a job or a log.
import { mkdir, rm } from '@agentlab/platform/files/fs';
import { readText, writeSecretEffect } from '@agentlab/platform/files';
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';

export interface LinearKeysApi {
  // the board's key ('' : none kept, or unreadable)
  readonly keyOf: (board: string) => Effect.Effect<string>;
  readonly hasKey: (board: string) => Effect.Effect<boolean>;
  readonly saveKey: (board: string, key: string) => Effect.Effect<void>;
  // a deleted board's key, gone with it
  readonly dropKey: (board: string) => Effect.Effect<void>;
}

export class LinearKeysService extends Context.Service<LinearKeysService, LinearKeysApi>()(
  'agentlab/linear/LinearKeysService',
) {
  // `secrets`: the service's secrets folder
  static make(secrets: string): LinearKeysApi {
    const pathOf = (board: string) => join(secrets, 'linear', `${board}.key`);
    const keyOf = (board: string) => Effect.sync(() => readText(pathOf(board))?.trim() ?? '');
    return {
      keyOf,
      hasKey: (board) => Effect.map(keyOf(board), (key) => key !== ''),
      saveKey: (board, key) =>
        Effect.orDie(
          Effect.andThen(
            mkdir(join(secrets, 'linear'), { recursive: true, mode: 0o700 }),
            writeSecretEffect(pathOf(board), key),
          ),
        ),
      dropKey: (board) => Effect.orDie(rm(pathOf(board), { force: true })),
    };
  }

  static layer(secrets: string): Layer.Layer<LinearKeysService> {
    return Layer.succeed(LinearKeysService, LinearKeysService.make(secrets));
  }
}
