// Learned memory peaks per job signature (<data>/hub/throttle/peaks.json: {signature: [MB, ...]}, the last few runs).
// This is the file's only owner: the broker learns and estimates through it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomicEffect } from '@agentlab/platform/files';
import { mkdir } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { pyDumps } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/core/host-context.ts';
import { DEFAULT_MB, DEFAULT_OTHER_MB, PEAK_HISTORY, PEAK_MARGIN } from './utils/settings.ts';

interface Peaks {
  readonly known: (signature: string) => Effect.Effect<boolean>;
  readonly estimateMb: (signature: string, tool: string) => Effect.Effect<number>;
  readonly record: (signature: string, peakMb: number) => Effect.Effect<void, FsError>;
}

export class ThrottlePeaksService extends Context.Service<ThrottlePeaksService, Peaks>()(
  'agentlab/throttle/ThrottlePeaksService',
) {
  // Over the peaks.json in `dir`, read now.
  static make(dir: string): Peaks {
    let loaded: unknown;
    try {
      loaded = JSON.parse(readFileSync(join(dir, 'peaks.json'), 'utf8'));
    } catch {
      loaded = {};
    }
    const history: Record<string, number[]> = {};
    if (typeof loaded === 'object' && loaded !== null) {
      for (const [k, v] of Object.entries(loaded)) {
        if (Array.isArray(v)) history[k] = v.filter((n): n is number => typeof n === 'number');
      }
    }
    return {
      known: (signature) => Effect.sync(() => signature in history),
      estimateMb: (signature, tool) =>
        Effect.sync(() => {
          const seen = history[signature];
          if (seen?.length) return Math.round(Math.max(...seen) * PEAK_MARGIN);
          return DEFAULT_MB[tool] ?? DEFAULT_OTHER_MB;
        }),
      record: (signature, peakMb) =>
        Effect.suspend(() => {
          history[signature] = [...(history[signature] ?? []), peakMb].slice(-PEAK_HISTORY);
          // the bytes the Python host wrote
          return Effect.andThen(
            mkdir(dir, { recursive: true }),
            writeFileAtomicEffect(join(dir, 'peaks.json'), pyDumps(history, { indent: 1, sortKeys: true })),
          );
        }),
    };
  }

  static readonly layer: Layer.Layer<ThrottlePeaksService, never, HostContext> = Layer.effect(
    this,
    Effect.map(Effect.service(HostContext), (host) => this.of(this.make(host.paths.throttle))),
  );
}
