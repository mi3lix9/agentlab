// Waits for T3 to be idle before moving it to a new version; kept on disk, since each check is a job of its own.
import { readJson, writeJsonAtomicEffect } from '@agentlab/platform/files';
import { mkdir } from '@agentlab/platform/files/fs';
import { logger } from '@agentlab/platform/log';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import type { ToolboxFailed } from './errors.ts';
import { ToolboxUpdaterService } from './updater.service.ts';
import { failed } from './utils/failed.ts';
import {
  WAITER,
  WAITING,
  WaiterFile,
  waiterFromFile,
  waiterToFile,
  type Settings,
  type Step,
  type WaiterState,
} from './utils/updater.ts';
import { dirname } from 'node:path';

const log = logger('updater');

export interface WaiterOptions {
  path?: string;
  clock?: () => number; // epoch ms
}

export class ToolboxWaiterService extends Context.Service<
  ToolboxWaiterService,
  { readonly step: (ps: string, waiting?: string) => Effect.Effect<Step, ToolboxFailed> }
>()('agentlab/toolbox/ToolboxWaiterService') {
  static make(settings: Settings, options: WaiterOptions = {}) {
    return Effect.gen(function* make() {
      const updater = yield* ToolboxUpdaterService;
      const path = options.path ?? WAITER;
      const clock = options.clock ?? (() => Date.now());

      const load = Effect.sync((): WaiterState => {
        try {
          const file = readJson(path, WaiterFile);
          return file ? waiterFromFile(file) : { since: null, until: 0 };
        } catch {
          return { since: null, until: 0 };
        }
      });

      const save = (state: WaiterState) =>
        Effect.gen(function* saving() {
          yield* mkdir(dirname(path), { recursive: true });
          yield* writeJsonAtomicEffect(path, waiterToFile(state));
        }).pipe(Effect.mapError(failed('waiter')));

      const step = (ps: string, waiting = WAITING) =>
        Effect.gen(function* stepping() {
          const state = yield* load;
          if (clock() < state.until) return 'deferred' satisfies Step;
          const aligned = yield* updater.alignT3(ps, waiting);
          if (aligned !== 'busy') {
            yield* save({ ...state, since: null });
            return aligned;
          }
          const since = state.since ?? clock();
          if (clock() - since < settings.waitHours * HOUR_MS) {
            yield* save({ ...state, since });
            return 'busy' satisfies Step;
          }
          if (settings.onBusy === 'resume') {
            yield* updater.resumeT3(waiting);
            yield* save({ ...state, since: null });
            return 'resumed' satisfies Step;
          }
          log.info(`T3 busy for ${settings.waitHours} h; the new version waits for the next cycle`);
          yield* save({ since: null, until: clock() + Math.max(settings.hours, 1) * HOUR_MS });
          return 'deferred' satisfies Step;
        });

      return { step };
    });
  }

  static layer(
    settings: Settings,
    options: WaiterOptions = {},
  ): Layer.Layer<ToolboxWaiterService, never, ToolboxUpdaterService> {
    return Layer.effect(ToolboxWaiterService, ToolboxWaiterService.make(settings, options));
  }
}
