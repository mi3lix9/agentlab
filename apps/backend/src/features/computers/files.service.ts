// The computers agents use through agentlab-local, one file per agent in <data>/computers/<agent>.json, 0600, so only the
// hub reads a token. Reads and writes, no rules.
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { COMPUTER_ID } from '@agentlab/core/local-rules';
import { readJson, writeSecret } from '@agentlab/platform/files';
import { Context, Effect, Layer } from 'effect';
import { Stored } from './schema.ts';

export interface ComputerFiles {
  readonly get: (agent: string) => Effect.Effect<Stored | undefined>;
  readonly byId: (id: string) => Effect.Effect<Stored | undefined>;
  readonly save: (computer: Stored) => Effect.Effect<void>;
  readonly remove: (agent: string) => Effect.Effect<void>;
}

export class ComputersFilesService extends Context.Service<ComputersFilesService, ComputerFiles>()(
  'agentlab/computers/ComputersFilesService',
) {
  static make(folder: string): ComputerFiles {
    const file = (agent: string): string => join(folder, `${agent.replace(/[^\w-]/g, '_')}.json`);
    const read = (agent: string): Stored | undefined => {
      try {
        return readJson(file(agent), Stored);
      } catch {
        return undefined; // a broken file reads as none: pairing again replaces it
      }
    };
    return {
      get: (agent) => Effect.sync(() => read(agent)),
      byId: (id) =>
        Effect.sync(() => {
          if (!COMPUTER_ID.test(id)) return undefined;
          let names: string[];
          try {
            names = readdirSync(folder);
          } catch {
            return undefined;
          }
          for (const name of names) {
            if (!name.endsWith('.json')) continue;
            const c = read(name.slice(0, -5));
            if (c?.id === id) return c;
          }
          return undefined;
        }),
      save: (computer) =>
        Effect.sync(() => {
          mkdirSync(folder, { recursive: true, mode: 0o700 });
          writeSecret(file(computer.agent), JSON.stringify(computer, null, 1));
        }),
      remove: (agent) =>
        Effect.sync(() => {
          rmSync(file(agent), { force: true });
        }),
    };
  }

  // over <data>/computers
  static layer(data: string): Layer.Layer<ComputersFilesService> {
    return Layer.succeed(ComputersFilesService, ComputersFilesService.make(join(data, 'computers')));
  }
}
