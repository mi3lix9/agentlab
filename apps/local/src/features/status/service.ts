// `status`, `show`, `stop`, `rotate` and `uninstall`: each reads what the background instance wrote and acts on it.
import { rm } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { Context, Effect, Layer } from 'effect';
import { existsSync } from 'node:fs';
import { ConfigStore } from '@/core/config.ts';
import type { ConfigBroken, ProgramFailed } from '@/core/errors.ts';
import { Programs } from '@/core/programs.ts';
import { RunningStore } from '@/core/running.ts';
import { newToken, paired } from '@/core/utils/config.ts';
import { configDir, logFile, system } from '@/core/utils/paths.ts';
import { connectorAddress, HubService } from '@/features/hub/index.ts';
import { ServiceManagerService, type ServiceFailed } from '@/features/service/index.ts';
import { SetupService } from '@/features/setup/index.ts';
import { StatusRefused } from './errors.ts';
import { binaryOf, windowsRemoval } from './utils/removal.ts';
import type { Report, Shown } from './utils/report.ts';

export type StatusFailed = StatusRefused | ConfigBroken | ProgramFailed | ServiceFailed | FsError;

// What changing the token came to.
export type Rotation = { kind: 'not-set-up' } | { kind: 'not-running' } | { kind: 'rotated'; started: boolean };

// What `uninstall` removed: the setup's folder, and this program when it is a binary.
export interface Removed {
  dir: string;
  binary: string | undefined;
}

export class StatusService extends Context.Service<
  StatusService,
  {
    readonly report: () => Effect.Effect<Report, ConfigBroken | FsError>;
    readonly shown: () => Effect.Effect<Shown, ConfigBroken | FsError>;
    // Ends the instance and keeps it from starting again; true when something was running.
    readonly stop: () => Effect.Effect<boolean, ServiceFailed>;
    // A new token, told to the hub with the old one first so the relay never refuses the connector's computer.
    readonly rotate: () => Effect.Effect<Rotation, StatusFailed>;
    // Stops it, tells the hub (when it can't be told, the sheet's Forget does it) and removes the setup and the binary.
    readonly uninstall: () => Effect.Effect<Removed, StatusFailed>;
  }
>()('agentlab/status/StatusService', {
  make: Effect.gen(function* making() {
    const config = yield* ConfigStore;
    const store = yield* RunningStore;
    const programs = yield* Programs;
    const relay = yield* HubService;
    const service = yield* ServiceManagerService;
    const setup = yield* SetupService;

    return {
      report: () =>
        Effect.gen(function* reporting() {
          const c = yield* config.load();
          if (!c) return { kind: 'not-set-up' } as const;
          const running = yield* store.current();
          return { kind: 'set-up', config: c, running, lines: yield* store.lastLines(8), logFile: logFile() } as const;
        }),
      shown: () =>
        Effect.gen(function* showing() {
          const c = yield* config.load();
          if (!c) return { kind: 'not-set-up' } as const;
          if (!paired(c)) return { kind: 'not-paired' } as const;
          return {
            kind: 'paired',
            address: connectorAddress(c),
            token: c.token,
            running: Boolean(yield* store.current()),
          } as const;
        }),
      stop: () => service.stop(),
      rotate: () =>
        Effect.gen(function* rotating() {
          const c = yield* config.load();
          if (!c || !paired(c)) return { kind: 'not-set-up' } as const;
          const tunnel = (yield* store.current())?.tunnel;
          if (!tunnel) return { kind: 'not-running' } as const;
          const next = { ...c, token: newToken() };
          yield* relay
            .report(c, { url: tunnel, why: '', token: next.token })
            .pipe(
              Effect.mapError(
                (e) => new StatusRefused({ message: `the hub did not take the new token: ${e.message}` }),
              ),
            );
          yield* config.save(next);
          yield* service.stop();
          return { kind: 'rotated', started: yield* setup.startBackground(next) } as const;
        }),
      uninstall: () =>
        Effect.gen(function* uninstalling() {
          yield* service.stop();
          const c = yield* config.load();
          if (c && paired(c)) yield* Effect.ignore(relay.forget(c));
          const dir = configDir();
          yield* config.forget(dir);
          const bin = binaryOf(yield* service.selfCommand());
          if (bin && existsSync(bin)) {
            if (system() === 'windows') yield* programs.leave(windowsRemoval(bin));
            else yield* rm(bin, { force: true });
          }
          return { dir, binary: bin };
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
