// This agent's T3 server as the updater asks about it: the Accounts app on loopback, through its contract, with the
// agent's Accounts key. Accounts alone opens T3's database and runs its supervisord program.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { client } from '@agentlab/core';
import { KEY_HEADER, PORT } from '@agentlab/core/accounts';
import { runtime } from '@agentlab/core/runtime';
import { Context, Effect, Layer } from 'effect';
import type { ToolboxFailed } from './errors.ts';
import { failed } from './utils/failed.ts';

interface T3Server {
  readonly busy: Effect.Effect<boolean, ToolboxFailed>; // a run is in progress; fails when Accounts cannot say
  readonly restart: Effect.Effect<void, ToolboxFailed>; // fails when supervisord refuses
  readonly up: Effect.Effect<boolean, ToolboxFailed>; // T3 answers on its port
}

export interface T3Options {
  base?: string;
  home?: string;
  timeoutMs?: number; // a restart waits for supervisord
}

export class ToolboxT3Client extends Context.Service<ToolboxT3Client, T3Server>()('agentlab/toolbox/ToolboxT3Client') {
  static make(options: T3Options = {}): T3Server {
    const { base = `http://127.0.0.1:${PORT}`, home = process.env['HOME'] ?? homedir(), timeoutMs = 150_000 } = options;
    // the key is read at each call, so a rotated one is used at once
    const accountsKey = (): string => {
      try {
        return readFileSync(join(home, '.config', 'agent', 'accounts-key'), 'utf8').trim();
      } catch {
        return '';
      }
    };
    const api = () => client(runtime, { base, timeoutMs, headers: { [KEY_HEADER]: accountsKey() } });
    return {
      busy: Effect.tryPromise({ try: async () => (await api().busy({})).busy, catch: failed('accounts') }),
      restart: Effect.tryPromise({
        try: async () => {
          await api().restart({});
        },
        catch: failed('accounts'),
      }),
      up: Effect.tryPromise({ try: async () => (await api().health({})).up, catch: failed('accounts') }),
    };
  }

  static layer(options: T3Options = {}): Layer.Layer<ToolboxT3Client> {
    return Layer.sync(ToolboxT3Client, () => ToolboxT3Client.of(ToolboxT3Client.make(options)));
  }
}
