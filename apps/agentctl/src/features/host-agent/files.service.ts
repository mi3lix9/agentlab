// Writing the host agent's files: only when they differ (an existing file keeps its mode), a dry run showing each as a
// diff, and the modes it keeps them at.
import { Context, Effect, Layer } from 'effect';
import { chmodSync } from 'node:fs';
import { Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { HostAgentProbeService, type HostAgentProbe } from './probe.service.ts';

type Failure = Failed | TimeoutExpired;

export interface HostAgentFiles {
  // Writes `text` when it differs; true when it did (or would, on a dry run, which shows the diff).
  readonly write: (
    plan: Plan,
    what: string,
    path: string,
    text: string,
    mode?: number,
  ) => Effect.Effect<boolean, Failure>;
  readonly chmod: (plan: Plan, path: string, mode: number) => Effect.Effect<void, Failure>;
  // A unified diff of the file now against `text`, shown under a dry run's "would write".
  readonly diff: (path: string, text: string) => Effect.Effect<string, Failure>;
}

export class HostAgentFilesService extends Context.Service<HostAgentFilesService, HostAgentFiles>()(
  'agentlab/host-agent/HostAgentFilesService',
) {
  static make(util: UtilApi, probe: HostAgentProbe): HostAgentFiles {
    const diff = (path: string, text: string): Effect.Effect<string, Failure> =>
      Effect.gen(function* diffing() {
        const now = (yield* util.isFile(path)) ? path : '/dev/null';
        const [, out] = yield* util.run(
          ['diff', '-u', '--label', `${path} (now)`, '--label', `${path} (after)`, now, '-'],
          { check: false, input: text },
        );
        return out;
      });

    const write = (
      plan: Plan,
      what: string,
      path: string,
      text: string,
      mode = 0o600,
    ): Effect.Effect<boolean, Failure> =>
      Effect.gen(function* writing() {
        if (!(yield* util.differs(path, text))) return false;
        yield* plan.change(
          what,
          null,
          Effect.gen(function* saving() {
            yield* util.writeAtomic(path, text, (yield* probe.modeOf(path)) ?? mode);
          }),
        );
        if (plan.dry) for (const line of (yield* diff(path, text)).split('\n')) yield* util.say(`      ${line}`);
        return true;
      });

    const chmod = (plan: Plan, path: string, mode: number): Effect.Effect<void, Failure> =>
      Effect.gen(function* moding() {
        const now = yield* probe.modeOf(path);
        if (now === undefined || now === mode) return;
        const octal = (n: number): string => n.toString(8).padStart(4, '0');
        yield* plan.change(
          `set ${path} to mode ${octal(mode)} (now ${octal(now)})`,
          null,
          Effect.sync(() => {
            chmodSync(path, mode);
          }),
        );
      });

    return { write, chmod, diff };
  }

  static layer: Layer.Layer<HostAgentFilesService, never, Util | HostAgentProbeService> = Layer.effect(
    HostAgentFilesService,
    Effect.gen(function* made() {
      return HostAgentFilesService.of(HostAgentFilesService.make(yield* Util, yield* HostAgentProbeService));
    }),
  );
}
