// Talking to a stack's queue over its unix socket, and reading the host queue's jobs.
import type { JobView } from '@agentlab/core';
import { queueOf, titleOf, viewOf } from '@agentlab/platform/queue';
import { Context, Effect, Layer } from 'effect';
import { Failed, Util, type UtilApi } from '@/core/util.ts';
import { decode, encode, HOST_QUEUE, HOST_QUEUE_SOCKET, type Auth } from './utils/queues.ts';

export interface StacksQueues {
  // send one command to the Valkey on `socket` (as `auth`'s user when given) and return its reply
  command(
    socket: string,
    args: string[],
    timeoutS?: number,
    auth?: Auth,
  ): Effect.Effect<string | number | null, Failed>;
  // a snapshot of the queue on `socket` in its folder's dump.rdb: BGSAVE, then wait for LASTSAVE to move
  snapshot(socket: string, auth?: Auth, waitS?: number): Effect.Effect<void, Failed>;
  // the host queue's jobs that need a person (failed) or are under way (active, retrying), for `status`
  hostJobs(socket?: string): Effect.Effect<JobView[] | null>;
}

export class StacksQueuesService extends Context.Service<StacksQueuesService, StacksQueues>()(
  'agentlab/stacks/StacksQueuesService',
) {
  static make(util: UtilApi): StacksQueues {
    const command = (
      socket: string,
      args: string[],
      timeoutS = 10,
      auth?: Auth,
    ): Effect.Effect<string | number | null, Failed> =>
      Effect.callback<string | number | null, Failed>((resume) => {
        let got = '';
        let authing = auth !== undefined;
        const fail = (message: string): void => {
          resume(Effect.fail(new Failed(`${socket}: ${message}`)));
        };
        const timer = setTimeout(() => {
          fail(`no answer to ${args[0] ?? ''} in ${timeoutS} s`);
        }, timeoutS * 1000);
        Bun.connect({
          unix: socket,
          socket: {
            open(s) {
              s.write((auth ? encode(['AUTH', auth.user, auth.password]) : '') + encode(args));
            },
            data(s, chunk) {
              got += chunk.toString();
              if (authing) {
                // AUTH answers with one line: +OK or an error
                const end = got.indexOf('\r\n');
                if (end < 0) return;
                const answer = decode(got.slice(0, end + 2));
                if (answer?.error) {
                  clearTimeout(timer);
                  s.end();
                  fail(answer.error);
                  return;
                }
                authing = false;
                got = got.slice(end + 2);
              }
              const reply = decode(got);
              if (!reply) return;
              clearTimeout(timer);
              s.end();
              if (reply.error) fail(reply.error);
              else resume(Effect.succeed(reply.value));
            },
            error(_s, error) {
              clearTimeout(timer);
              fail(error.message);
            },
          },
        }).catch((error: unknown) => {
          clearTimeout(timer);
          fail((error as Error).message);
        });
        return Effect.sync(() => {
          clearTimeout(timer);
        });
      });

    const snapshot = (socket: string, auth?: Auth, waitS = 120): Effect.Effect<void, Failed> =>
      Effect.gen(function* snapshotting() {
        const before = yield* command(socket, ['LASTSAVE'], 10, auth);
        yield* command(socket, ['BGSAVE'], 10, auth);
        const deadline = (yield* util.monotonic) + waitS;
        while ((yield* util.monotonic) < deadline) {
          if ((yield* command(socket, ['LASTSAVE'], 10, auth)) !== before) return;
          yield* util.sleep(0.5);
        }
        return yield* new Failed(`${socket}: the snapshot did not finish within ${waitS} s`);
      });

    const hostJobs = (socket: string = HOST_QUEUE_SOCKET): Effect.Effect<JobView[] | null> =>
      Effect.gen(function* listing() {
        if (!(yield* util.exists(socket))) return null;
        const queue = queueOf(HOST_QUEUE, { path: socket, maxRetriesPerRequest: 1, connectTimeout: 2000 });
        return yield* Effect.promise(async () => {
          try {
            const jobs = await queue.getJobs(['failed', 'active', 'delayed'], 0, 50);
            return await Promise.all(jobs.map((job) => viewOf(queue, job, titleOf([], job))));
          } catch {
            return null;
          }
        }).pipe(Effect.ensuring(Effect.promise(() => queue.close())));
      });

    return { command, snapshot, hostJobs };
  }

  static layer: Layer.Layer<StacksQueuesService, never, Util> = Layer.effect(
    StacksQueuesService,
    Effect.gen(function* made() {
      return StacksQueuesService.of(StacksQueuesService.make(yield* Util));
    }),
  );
}
