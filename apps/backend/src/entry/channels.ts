// The channels service: the person's chat-app connections, each a channel actor with its lifecycle, inbound events on
// their companions' queues, sends from each attached companion's queue on a channel, the HTTP API, and the webhook
// server every WhatsApp channel's GOWA posts to. It starts with the channels last applied (channels.db), then applies
// the person's channels as agentctl renders them (config.service.ts) at start and whenever that file changes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import Fastify from 'fastify';
import { SERVICE_QUEUE_USER, WEBHOOK_PORT } from '@agentlab/core/channels';
import { runMain } from '@agentlab/platform/io/main';
import { every } from '@agentlab/platform/io/time';
import { connection, stopWorkers } from '@agentlab/platform/queue';
import type { Worker } from 'bullmq';
import {
  ChannelsConfigService,
  ChannelsController,
  ChannelsDatabaseService,
  ChannelsJobs,
  ChannelsKeysService,
  ChannelsLayer,
  ChannelsRuntimeService,
  ChannelsService,
  ChannelsSpoolService,
  HttpHooks,
  keyApprover,
  readEnv,
  STAGING_KEPT_MS,
} from '@/features/channels/index.ts';
import { Database } from '@/core/database.ts';
import { Http } from '@/core/http.ts';
import { Log } from '@/core/log.ts';
import { Runner } from '@/core/runner.ts';

const program = Effect.gen(function* channelsProgram() {
  const log = yield* Log;
  const http = yield* Http;
  const database = yield* ChannelsDatabaseService;
  const keyFiles = yield* ChannelsKeysService;
  const env = readEnv();
  const readKeys = (dir: string) => Effect.runSync(keyFiles.read(dir));
  const { db, orphans } = yield* database.open(join(env.data, 'channels.db'));
  for (const line of orphans) log.warn(`channels.db v2 leaves out ${line}`);
  const conn = connection(undefined, {
    username: SERVICE_QUEUE_USER,
    password: readFileSync(env.queueKey, 'utf8').trim(),
  });
  const jobs = yield* ChannelsJobs.make;
  const sink = jobs.sink(conn);
  const workers: Worker[] = [];
  // copies left by sends and reads a crash or a stop cut short: all of them now, then any an hour old
  const spool = join(env.data, 'spool');
  const staging = yield* ChannelsSpoolService.make;
  const cleared = (names: string[]): void => {
    if (names.length) log.info(`cleared ${names.length} staging copies left over`);
  };
  cleared(staging.clearStaging(spool, 0));
  const clearing = every(STAGING_KEPT_MS / 6, () => {
    cleared(staging.clearStaging(spool, STAGING_KEPT_MS));
  });
  // a companion's hooks know the service by that companion's own key
  const hookHeaders = (base: string): Record<string, string> => {
    const companion = [...service.actors.values()]
      .flatMap((a) => a.channel.attach)
      .find((a) => a.hooks === base)?.companion;
    const key = companion ? readKeys(env.keys).companions.get(companion) : undefined;
    return key ? { authorization: `Bearer ${key}` } : {};
  };
  const runtime = ChannelsRuntimeService.layer({
    log,
    sink,
    approve: keyApprover(env.approvalKey, log),
    hooks: new HttpHooks(log, { headers: hookHeaders }),
    paths: { secrets: env.secrets, spool },
    worker: (actor, companion) => {
      const w = jobs.sendWorker(actor.channel.id, companion, conn, async (data, job) =>
        actor.sendQueued(companion, data.send, job),
      );
      workers.push(w);
      return w;
    },
  });
  const layer = ChannelsLayer(env.config).pipe(
    Layer.provide(Layer.mergeAll(Database.layer(db), runtime, Runner.layer(Effect))),
  );
  const { service, controller, config } = yield* Effect.all({
    service: ChannelsService,
    controller: ChannelsController,
    config: ChannelsConfigService,
  }).pipe(Effect.provide(layer));
  yield* service.start();
  yield* config.check();
  yield* config.watch();
  const app = Fastify({ logger: false, bodyLimit: 1 << 20 });
  controller.routes(app, () => readKeys(env.keys));
  const hooks = Fastify({ logger: false, bodyLimit: 1 << 20 });
  controller.webhooks(hooks);
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* stopChannels() {
      yield* config.stop();
      clearing.cancel();
      yield* Effect.promise(() => hooks.close());
      yield* Effect.promise(() => app.close());
      yield* Effect.promise(() => stopWorkers(workers.filter((w) => !w.closing)));
      yield* service.stop();
      yield* Effect.promise(() => sink.close());
    }).pipe(Effect.orDie),
  );
  yield* http.serve(app, { host: '0.0.0.0', port: env.port });
  yield* http.serve(hooks, { host: '0.0.0.0', port: WEBHOOK_PORT });
  log.info(`listening on ${env.port} (webhooks on ${WEBHOOK_PORT}) with ${service.actors.size} channel(s)`);
  return yield* Effect.never;
});

if (import.meta.main) {
  runMain(
    Effect.scoped(program).pipe(
      Effect.provide(
        Layer.mergeAll(Log.layer('channels'), Http.layer, ChannelsDatabaseService.layer, ChannelsKeysService.layer),
      ),
    ),
  );
}
