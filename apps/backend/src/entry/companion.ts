// Start-up: the migration from the Python companion (first start only), the chat apps' transports with every handler,
// the queue's workers and schedules, the hub's API, then the sensing pass: each time a followed chat changes (the agent
// says so; at least every IDLE_MS) each followed task's outbox and turn, reviews, polls, drafts and requests are
// looked at; what they decide to do runs as jobs. What changed is written when the work that changed it ends (flush.ts).
import { Effect, Layer } from 'effect';
import { mkdir } from '@agentlab/platform/files/fs';
import { runMain } from '@agentlab/platform/io/main';
import { every } from '@agentlab/platform/io/time';
import { connection, recoverStalled, stopWorkers } from '@agentlab/platform/queue';
import type { Worker } from 'bullmq';
import { CompanionConfig } from '@/core/companion-config.ts';
import { Http } from '@/core/http.ts';
import { Log } from '@/core/log.ts';
import { chat, remotes as channels } from '@/features/channels/index.ts';
import { mirror } from '@/features/cases/index.ts';
import {
  CompanionProcessLayer,
  CompanionsApiService,
  CompanionsMigrationService,
  CompanionsPassService,
  CompanionsWiringService,
  memory,
  settingsAccess,
} from '@/features/companions/index.ts';
import { outbox } from '@/features/outbox/index.ts';
import { drafts } from '@/features/posts/index.ts';
import { ReviewsBoxService, reviewing as reviews } from '@/features/reviews/index.ts';
import { decisions, guarded, jobs, machine, state, store, writeWith } from '@/features/tasks/index.ts';

const program = Effect.gen(function* companionProgram() {
  const config = yield* CompanionConfig;
  const wiring = yield* CompanionsWiringService;
  const migration = yield* CompanionsMigrationService;
  const pass = yield* CompanionsPassService;
  const { COMP, log } = config;
  yield* wiring.useHosts; // before the folders and the migration: both reach for the tasks and the outbox
  for (const d of [config.DATA, config.FILES, drafts.draftsFolder(), outbox.outboxFolder()])
    yield* mkdir(d, { recursive: true });
  jobs.useQueues(connection());
  yield* Effect.promise(() => channels.learnSettings()); // which channel is home and which are off, before they plug in
  channels.plug(); // before the migration: what it carries over speaks through them
  channels.plugPeople();
  yield* wiring.useReviews; // before the migration: it carries over the Python companion's queued reviews
  yield* migration.migrate();
  decisions.restore();
  machine.prepareAll(Object.values(state.tasks));
  store.restoreWith(machine.prepareOne);
  log.info(
    `${config.NAME} for ${config.AGENT}: owner ${config.owner()}, bridge ${config.BRIDGE}, ${Object.keys(state.tasks).length} live threads, mode ${config.mode()}`,
  );
  yield* Effect.promise(() => chat.connect());
  yield* Effect.promise(() => channels.connected());
  yield* wiring.wire;
  COMP.event('live', `${config.NAME} started`, { detail: `mode: ${config.mode()}` });
  yield* pass.checkSetup;
  // reviews: enough for the most "Reviews at a time" allows; the queue-wide limit (useSlots) is what holds them
  const workers: Worker[] = jobs.startWorkers({ reviews: 8 });
  yield* Effect.promise(() => reviews.useSlots());
  for (const q of jobs.queues()) {
    const ids = yield* Effect.promise(() => recoverStalled(q, jobs.resume));
    if (ids.length) log.info(`stopped by a restart, back in line: ${ids.join(', ')}`);
  }
  yield* pass.schedule;
  const api = yield* (yield* CompanionsApiService).serve;
  void guarded('case conversations', () => mirror.backfill());
  writeWith(() => Effect.runPromise(pass.write));
  // not through guarded: a write that ended with a write would never stop
  const beat = every(config.BEAT_MS, () => {
    memory.look();
    void Effect.runPromise(pass.write).catch((error: unknown) => {
      log.warn('heartbeat failed:', error);
    });
  });
  yield* Effect.forkScoped(pass.loop);
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      beat.cancel();
      writeWith(undefined);
      await api.close();
      await stopWorkers(workers); // a review's job goes back in line and follows the same chat after the restart
      await jobs.closeQueues();
      await channels.close();
      await chat.close();
    }),
  );
  yield* Effect.sync(() => {
    channels.listen();
  });
  yield* Effect.promise(() => chat.serve());
  return yield* Effect.never;
});

if (import.meta.main) {
  // `Log` starts the wide events of its T3 calls; the companion's config is read from the environment once, here
  const base = Layer.mergeAll(
    Log.layer('companion'),
    Http.layer,
    ReviewsBoxService.layer,
    CompanionConfig.layer({ env: process.env, settings: settingsAccess }),
  );
  runMain(Effect.scoped(program).pipe(Effect.provide(CompanionProcessLayer.pipe(Layer.provideMerge(base)))));
}
