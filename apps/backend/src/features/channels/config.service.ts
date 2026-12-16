// The person's channels as agentctl renders them (<data>/channels/<person>/config/channels.json, mounted read-only):
// applied at start and again whenever the file changes, so an add, remove, attach or detach made with agentctl, the hub
// or an agent's request applies live. A file the service refuses (a collision) leaves the channels as they were.
import { Context, Effect, Layer, Semaphore } from 'effect';
import { Channel } from '@agentlab/core/channels';
import { every, type Timer } from '@agentlab/platform/io/time';
import { z } from 'zod';
import { fileText, statOf } from '@/core/files.ts';
import { Runner } from '@/core/runner.ts';
import { ChannelsRuntimeService } from './runtime.service.ts';
import { ChannelsService } from './service.ts';

export const CHECK_EVERY_MS = 5_000;

export const ChannelsFile = z.strictObject({ channels: z.array(Channel) });

// The rendered file at `path`, applied through the channels service: looked at once, then watched.
export class ChannelsConfigService extends Context.Service<
  ChannelsConfigService,
  {
    // applies the file when it changed since the last look
    readonly check: () => Effect.Effect<void>;
    readonly watch: () => Effect.Effect<void>;
    readonly stop: () => Effect.Effect<void>;
  }
>()('agentlab/channels/ChannelsConfigService') {
  static make(path: string) {
    return Effect.gen(function* make() {
      const service = yield* ChannelsService;
      const { log } = yield* ChannelsRuntimeService;
      const run = yield* Runner;
      const lock = yield* Semaphore.make(1); // one look at a time, in the order asked
      let seen = ''; // the mtime and size last applied (or refused)
      let timer: Timer | null = null;

      const look = Effect.gen(function* looking() {
        let stamp: string;
        try {
          const st = statOf(path);
          stamp = `${st.mtimeMs}:${st.size}`;
        } catch {
          return; // not rendered yet: the channels last applied run on
        }
        if (stamp === seen) return;
        seen = stamp;
        let parsed: z.infer<typeof ChannelsFile>;
        try {
          parsed = ChannelsFile.parse(JSON.parse(fileText(path)));
        } catch (error) {
          log.warn(`${path} is not a channels file; nothing changed:`, String(error));
          return;
        }
        yield* service.apply(parsed.channels).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              log.info(`applied ${parsed.channels.length} channel(s) from ${path}`);
            }),
          ),
          Effect.catch((error) =>
            Effect.sync(() => {
              log.warn(`${path} was refused; nothing changed:`, String(error));
            }),
          ),
        );
      });
      const check = (): Effect.Effect<void> => lock.withPermits(1)(look);

      return {
        check,
        watch: () =>
          Effect.sync(() => {
            timer ??= every(CHECK_EVERY_MS, () => void run.promise(check()));
          }),
        stop: () =>
          Effect.sync(() => {
            timer?.cancel();
            timer = null;
          }),
      };
    });
  }

  static layer(path: string) {
    return Layer.effect(this, this.make(path)).pipe(Layer.provide(ChannelsService.layer));
  }
}
