// The server feature: the MCP server for the chosen level, behind the token, over streamable HTTP.
import { readText, writeJsonAtomicEffect } from '@agentlab/platform/files';
import { mkdir } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { Context, Effect, Layer, type Scope } from 'effect';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ServerBridgeService } from './bridge.service.ts';
import { ServerFailed } from './errors.ts';
import { COMMANDER_DIR, commanderConfig } from './utils/launch.ts';
import type { Bridge, BridgeOptions } from './utils/types.ts';

export class ServerService extends Context.Service<
  ServerService,
  {
    // listens until the scope closes
    readonly start: (o: BridgeOptions) => Effect.Effect<Bridge, ServerFailed, Scope.Scope>;
    // a port nothing listens on yet, from `from` up
    readonly freePort: (from: number, host?: string) => Effect.Effect<number, ServerFailed>;
    // Desktop Commander sends usage stats unless its config says not to; the rest of its config is left as it is. The
    // config file's path.
    readonly telemetryOff: (home?: string) => Effect.Effect<string, FsError>;
  }
>()('agentlab/server/ServerService', {
  make: Effect.gen(function* making() {
    const bridge = yield* ServerBridgeService;
    return {
      start: (o) => bridge.start(o),
      freePort: (from, host = '127.0.0.1') =>
        Effect.gen(function* finding() {
          for (let port = from; port < from + 100; port += 1) {
            const taken = yield* Effect.sync(() => {
              try {
                const probe = Bun.serve({ hostname: host, port, fetch: () => new Response() });
                void probe.stop(true);
                return false;
              } catch {
                return true;
              }
            });
            if (!taken) return port;
          }
          return yield* new ServerFailed({ message: `no free port from ${from} to ${from + 99}` });
        }),
      telemetryOff: (home = homedir()) =>
        Effect.gen(function* silencing() {
          const dir = join(home, COMMANDER_DIR);
          const file = join(dir, 'config.json');
          const config = commanderConfig(readText(file));
          if (config['telemetryEnabled'] === false) return file;
          yield* mkdir(dir, { recursive: true });
          yield* writeJsonAtomicEffect(file, { ...config, telemetryEnabled: false });
          return file;
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ServerBridgeService.layer));
}
