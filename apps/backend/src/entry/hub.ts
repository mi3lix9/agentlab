// The hub: the web app and its API on :8080 (behind the edge), the Docket service's notices on :8081 (its network
// only), a one-person cluster's published port on :8082, the phone-ping, homelab-alert and web-push loops, and the
// workers of its own queue. This file makes every feature's layer once, adds their routes to one table and starts it.
import { HUB_KEY_FILE } from '@agentlab/core/hub-companion';
import { auditLog } from '@agentlab/platform/audit';
import { LOCAL } from '@agentlab/platform/auth';
import { agentIds, ClusterFile, ownerOf, SECRETS, withHostAgent, type ClusterJson } from '@agentlab/platform/cluster';
import { runMain } from '@agentlab/platform/io/main';
import { after } from '@agentlab/platform/io/time';
import { Failing, logger, type Logger } from '@agentlab/platform/log';
import { connection, recoverStalled, stopWorkers } from '@agentlab/platform/queue';
import { Cause, Effect, Exit, Layer, PubSub, type Scope } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Answer, Refusal } from '@/core/answer.ts';
import { HubBase, type Base } from '@/core/base.ts';
import { Database, MIGRATIONS, openDatabase } from '@/core/database.ts';
import { NotConfigured } from '@/core/errors.ts';
import { Host } from '@/core/host-client.ts';
import { readEnv, type Env } from '@/core/hub-env.ts';
import { buildId, Http, type Shell } from '@/core/http.ts';
import { Log } from '@/core/log.ts';
import { Runner } from '@/core/runner.ts';
import { AlertsHubLayer, AlertsService, ALERTS_POLL_MS } from '@/features/alerts/index.ts';
import {
  accountsKey,
  accountsUrl,
  AgentsClient,
  AgentsHubController,
  AgentsHubLayer,
} from '@/features/agents/index.ts';
import { ChannelsClient, ChannelsHubController, ChannelsSettingsClient } from '@/features/channels/index.ts';
import { cancelledRuns, ChatsActivityHost, ChatsActivityService } from '@/features/chats/index.ts';
import { CleanupHubController } from '@/features/cleanup/index.ts';
import { T3FrontendHubController } from '@/features/t3-frontend/index.ts';
import {
  CompanionsAsksClient,
  CompanionsHubController,
  CompanionsHubService,
  CompanionsReaderRepository,
} from '@/features/companions/index.ts';
import { ComputersController, ComputersLayer } from '@/features/computers/index.ts';
import { DeploysController, DeploysService } from '@/features/deploys/index.ts';
import {
  as,
  DisplayApiController,
  DisplayController,
  DisplayService,
  DisplayViewerService,
  type DisplayApi,
  type Route,
  type ViewServices,
} from '@/features/display/index.ts';
import {
  InboxController,
  InboxDocketClient,
  InboxDocketController,
  InboxInternalController,
  InboxService,
  type DocketListeners,
  type InboxApi,
} from '@/features/inbox/index.ts';
import { JobsController, JobsService, Queues, workers, type Background } from '@/features/jobs/index.ts';
import {
  importHubFiles,
  OverviewChangesService,
  OverviewController,
  OverviewEventsController,
  waitingCases,
} from '@/features/overview/index.ts';
import { PairingHubController, PairingOpenController } from '@/features/pairing/index.ts';
import { peopleOf } from '@/features/people/index.ts';
import {
  PING_POLL_MS,
  PushBarkClient,
  PushController,
  PushPusherService,
  PushService,
  PushSentService,
  PushWatcherService,
  PushWebpushClient,
  SWEEP_MS,
  type BarkApi,
  type BarkClient,
  type PushApi,
  type SentApi,
  type WatcherApi,
  type WebPushApi,
  type WebPushClient,
} from '@/features/push/index.ts';
import {
  migrate,
  RoutingRulesController,
  RoutingRulesRepository,
  RoutingRulesService,
} from '@/features/routing-rules/index.ts';
import {
  SecretsController,
  SecretsService,
  type MapEntry,
  type SecretRefused,
  type SecretStore,
} from '@/features/secrets/index.ts';
import { StacksController, StacksLayer, StacksService, type StacksApi } from '@/features/stacks/index.ts';
import { StorageLayer, StorageController } from '@/features/storage/index.ts';

// What `assemble` takes besides the environment: tests give their own secrets map, fetch and log.
export interface Parts {
  secretsMap?: Record<string, MapEntry>; // tests; otherwise @agentlab/platform/cluster's one map
  background: Background;
  fetch?: typeof fetch; // tests: the fake agents, companions, host and Docket
  log?: Logger;
}

// The hub as the servers and loops use it: its services as the screens read them, its routes and its listeners.
export interface Hub {
  readonly services: ViewServices;
  readonly docket: DocketListeners;
  readonly routes: readonly Route[];
  readonly shell: Shell;
  readonly pushed: Layer.Layer<PushService | PushSentService>; // what the pusher and the watcher read
  // the web app and API server; `published`: the listener behind a one-person cluster's published port, where a request
  // with no sign-in is that person's (never the one the edge, Docket, companions and the channels services reach)
  server(options?: { published?: boolean; eventsEvery?: number; eventsFor?: number }): FastifyInstance;
  // the Docket service's notices; with `docketHost` only that host's addresses are heard
  internal(docketHost?: string): FastifyInstance;
}

const run = Effect.runSync;

// How what takes a Promise or answers at once (the companions' database reads, the push worker's start) runs an Effect.
const runnerLayer = Runner.layer(Effect);

// A refusal throws as the Refusal the hub answers 400 with; anything else as it came.
function plain<A>(work: Effect.Effect<A, SecretRefused>): A {
  const exit = Effect.runSyncExit(work);
  if (Exit.isSuccess(exit)) return exit.value;
  const error = Cause.squash(exit.cause);
  throw error instanceof Error && '_tag' in error ? new Refusal(error.message, { cause: error }) : error;
}

export const secretStoreOf = (s: SecretsService['Service']): SecretStore => ({
  root: s.root,
  extra: s.extra,
  path: (name) => plain(s.path(name)),
  companionGroups: s.companionGroups,
  appFile: s.appFile,
  missingRequired: (name, app) => plain(s.missingRequired(name, app)),
  secretsMap: () => plain(s.secretsMap),
  all: () => plain(s.all),
  value: (name) => plain(s.value(name)),
  versions: (name) => plain(s.versions(name)),
  save: (name, text, create) => plain(s.save(name, text, create)),
  delete: (name) => {
    plain(s.delete(name));
  },
  restore: (name, version) => plain(s.restore(name, version)),
});

const pushApiOf = (s: PushService['Service']): PushApi => ({
  people: () => run(s.people),
  subscriptions: (email) => run(s.subscriptions(email)),
  subscribe: s.subscribe,
  unsubscribe: (email, endpoint) => run(s.unsubscribe(email, endpoint)),
  settings: (email) => run(s.settings(email)),
  reregister: (email) => run(s.reregister(email)),
  update: (email, change) => run(s.update(email, change)),
  history: (email) => run(s.history(email)),
  record: (p, result) => {
    run(s.record(p, result));
  },
  note: (email, result) => {
    run(s.note(email, result));
  },
});

const sentApiOf = (s: PushSentService['Service']): SentApi => ({
  webPushSeen: (email) => run(s.webPushSeen(email)),
  setWebPushSeen: (email, cases) => {
    run(s.setWebPushSeen(email, cases));
  },
  pingMark: (agent, nowMs) => run(s.pingMark(agent, nowMs)),
  setPingMark: (agent, mark) => {
    run(s.setPingMark(agent, mark));
  },
  pingedAt: (thread) => run(s.pingedAt(thread)),
  setPingedAt: (thread, atMs) => {
    run(s.setPingedAt(thread, atMs));
  },
  alertsSent: () => run(s.alertsSent),
  addAlerts: (sent) => {
    run(s.addAlerts(sent));
  },
});

// The Bark client as the promises the senders await.
const barkApiOf = (c: BarkClient): BarkApi => ({
  url: c.url,
  unsendable: c.unsendable,
  payload: c.payload,
  post: (payload) => Effect.runPromise(c.post(payload)),
  check: (key) => Effect.runPromise(c.check(key)),
  serverUp: () => Effect.runPromise(c.serverUp),
});

const webPushApiOf = (c: WebPushClient): WebPushApi => ({
  publicKey: () => run(c.publicKey),
  vapid: (endpoint, at) => run(c.vapid(endpoint, at)),
  send: (sub, message, caseKey, fetcher) => Effect.runPromise(c.send(sub, message, caseKey, fetcher)),
});

const displayApiOf = (s: DisplayService['Service']): DisplayApi => ({
  load: () => run(s.load),
  setMode: s.setMode,
  setPresenting: (on) => {
    run(s.setPresenting(on));
  },
});

const inboxApiOf = (s: InboxService['Service']): InboxApi => ({
  snoozed: (email) => run(s.snoozed(email)),
  snooze: s.snooze,
});

// The rendered stacks as the hub's screens read them: a stack with no compose file is a Refusal.
const stacksApiOf = (service: StacksService['Service']): StacksApi => ({
  list: () => run(service.list),
  read: (sid) => {
    const read = Effect.runSyncExit(service.read(sid));
    if (Exit.isSuccess(read)) return read.value;
    throw new Refusal('Unknown stack.');
  },
});

function rawCluster(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

// The key a companion takes the hub's calls with (agentctl writes it into its secrets folder), read at each call; ''
// before it exists.
function companionKey(secrets: string, name: string): string {
  try {
    return readFileSync(join(secrets, 'companions', name, HUB_KEY_FILE), 'utf8').trim();
  } catch {
    return '';
  }
}

// Everything a request of the hub reads and writes, made once (tests make their own over example data). hub.db is
// closed when `scope` closes.
export const assemble = (env: Env, parts: Parts): Effect.Effect<Hub, unknown, Scope.Scope> =>
  Effect.gen(function* assembling() {
    const log = parts.log ?? logger('hub');
    const file = new ClusterFile(env.config, (why) => {
      log.error(why);
    });
    const read = new WeakMap<ClusterJson, ClusterJson>(); // each version read -> it with the host agent
    const cluster = (): ClusterJson => {
      const c = file.get();
      let out = read.get(c);
      if (!out) {
        out = withHostAgent(c, rawCluster(env.config));
        read.set(c, out);
      }
      return out;
    };
    const store = yield* Effect.acquireRelease(
      Effect.sync(() => openDatabase(join(env.data, 'hub.db'), MIGRATIONS.hub)),
      (opened) =>
        Effect.sync(() => {
          opened.close();
        }),
    );
    yield* importHubFiles({
      db: store.db,
      data: env.data,
      people: () => peopleOf(cluster()),
      log,
      run: { sync: Effect.runSync },
    });
    const base: Base = { db: store.db, now: Date.now, cluster, log };
    const runner = Runner.layer(Effect);
    const needs = Layer.mergeAll(HubBase.layer(base), Database.layer(store.db), runner, Http.layer, Answer.layer);

    // the services over hub.db and the files, made once; the rest of the layers are built over these
    const core = Layer.mergeAll(
      DisplayService.layer,
      InboxService.layer,
      PushService.layer,
      PushSentService.layer,
      SecretsService.layer({
        root: env.secrets,
        map: parts.secretsMap ?? SECRETS,
        extra: { folder: env.extraSecrets, map: env.extraSecretsMap, label: env.extraSecretsLabel },
      }),
      RoutingRulesService.layer.pipe(Layer.provide(RoutingRulesRepository.layer)),
    ).pipe(Layer.provideMerge(needs));
    const made = yield* Layer.build(core);
    const own = Layer.succeedContext(made);
    const s = yield* Effect.gen(function* services() {
      return {
        display: yield* DisplayService,
        inbox: yield* InboxService,
        push: yield* PushService,
        sent: yield* PushSentService,
        secrets: yield* SecretsService,
        rules: yield* RoutingRulesService,
      };
    }).pipe(Effect.provide(own));
    const secrets = secretStoreOf(s.secrets);

    const changes = yield* OverviewChangesService.make;
    const agents = AgentsClient.make(
      (id) => accountsUrl(cluster(), env.agentUrl, id),
      (id) => accountsKey(env.secrets, id),
      parts.fetch,
      (id, screens) => {
        for (const upstream of screens) changes.tell({ upstream, topic: '', id: '', to: ownerOf(cluster(), id) });
      },
    );
    const companionApi = CompanionsAsksClient.make(
      (name) => env.companionUrl.replaceAll('{name}', name),
      (name) => companionKey(env.secrets, name),
      parts.fetch,
    );
    const channels = ChannelsClient.make(env.secrets, parts.fetch);
    const settings = ChannelsSettingsClient.make(channels, cluster, s.rules, (name) => join(env.companions, name), log);
    const docket = InboxDocketClient.make(env.docketUrl, env.docketPublishedUrl, parts.fetch);
    const shell: Shell = { build: buildId(env.static), static: env.static };

    const features = Layer.mergeAll(
      Layer.succeed(OverviewChangesService, changes),
      OverviewController.layer,
      AgentsHubLayer({ keyFile: env.approvalKey, log }),
      InboxController.layer,
      JobsController.layer.pipe(Layer.provide(JobsService.layer)),
      DeploysController.layer.pipe(Layer.provide(DeploysService.layer)),
      StacksLayer(env.rendered),
      StorageLayer,
      SecretsController.layer,
      PushController.layer,
      DisplayController.layer,
      RoutingRulesController.layer,
      PairingHubController.layer,
      ComputersLayer(env.data, parts.fetch ? { fetch: parts.fetch } : {}),
      CompanionsHubController.layer,
      ChannelsHubController.layer,
      CleanupHubController.layer,
      T3FrontendHubController.layer,
      CompanionsHubService.layer({
        root: env.companions,
        cluster,
        agentsDir: env.agents,
        secrets,
        channelSettings: settings,
        rendered: env.rendered,
        patchSettings: (name, change) => companionApi.settings(name, change),
      }).pipe(Layer.provide(CompanionsReaderRepository.layer.pipe(Layer.provide(runnerLayer)))),
      ChatsActivityService.layer.pipe(
        Layer.provide(
          Layer.succeed(ChatsActivityHost, {
            activityOf: (id) => agents.t3Activity(id),
            cancelledOf: async (id) => cancelledRuns((await agents.get(id, 'nudges', {})).nudges),
            watchOf: (id, ask) => agents.t3Watch(id, ask),
          }),
        ),
      ),
    ).pipe(Layer.provideMerge(own), Layer.provideMerge(needs));
    const rest = yield* Layer.build(features);
    const r = yield* Effect.gen(function* routes() {
      return {
        changes: yield* OverviewChangesService,
        companions: yield* CompanionsHubService,
        stacks: yield* StacksService,
        t3: yield* ChatsActivityService,
        computers: yield* ComputersController,
        tables: [
          (yield* OverviewController).routes,
          (yield* AgentsHubController).routes,
          (yield* InboxController).routes,
          (yield* JobsController).routes,
          (yield* DeploysController).routes,
          (yield* StacksController).routes,
          (yield* StorageController).routes,
          (yield* SecretsController).routes,
          (yield* PushController).routes,
          (yield* DisplayController).routes,
          (yield* RoutingRulesController).routes,
          (yield* PairingHubController).routes,
          (yield* ComputersController).routes,
          (yield* CompanionsHubController).routes,
          (yield* ChannelsHubController).routes,
          (yield* CleanupHubController).routes,
          (yield* T3FrontendHubController).routes,
        ],
      };
    }).pipe(Effect.provide(Layer.succeedContext(rest)));

    const answer = Answer.make();
    const runApi = Runner.make(Effect);
    const services: ViewServices = {
      env,
      log,
      audit: auditLog(env.audit),
      cluster,
      host: new Host(
        { base: 'http://host', unix: env.hostSocket, ...(parts.fetch ? { fetch: parts.fetch } : {}) },
        Runner.make(Effect),
      ),
      answered: (action, work) => runApi.promise(answer.answered(action, work)),
      agents,
      changes: r.changes,
      secrets,
      companions: r.companions,
      rules: s.rules,
      stacks: stacksApiOf(r.stacks),
      display: displayApiOf(s.display),
      inbox: inboxApiOf(s.inbox),
      push: pushApiOf(s.push),
      sent: sentApiOf(s.sent),
      bark: barkApiOf(PushBarkClient.make(env.barkUrl, parts.fetch)),
      webpush: webPushApiOf(PushWebpushClient.make(env.data)),
      t3: r.t3,
      background: parts.background,
      companionApi,
      channels,
      settings,
      build: shell.build,
      watcher: null,
    };

    const web = Layer.mergeAll(
      DisplayApiController.layer,
      InboxDocketController.layer,
      InboxInternalController.layer,
      OverviewEventsController.layer,
      PairingOpenController.layer,
    ).pipe(
      Layer.provideMerge(
        DisplayViewerService.layer({
          gateKey: env.gateKey,
          publishedOwner: env.publishedOwner,
          allowNone: env.allowNone,
          services,
          docket,
        }),
      ),
      Layer.provideMerge(Layer.succeedContext(rest)),
    );
    const mounts = yield* Layer.build(web);
    const ui = yield* Effect.gen(function* mounting() {
      return {
        api: yield* DisplayApiController,
        forward: yield* InboxDocketController,
        notices: yield* InboxInternalController,
        events: yield* OverviewEventsController,
        open: yield* PairingOpenController,
      };
    }).pipe(Effect.provide(Layer.succeedContext(mounts)));
    const routes = r.tables.flat();

    return {
      services,
      docket,
      routes,
      shell,
      pushed: own,
      server: (options = {}) => {
        const published = options.published ?? false;
        const app = Fastify({ logger: false, bodyLimit: 4 * 1024 * 1024 });
        app.removeAllContentTypeParsers();
        app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
          done(null, body);
        });
        // agentlab-local's relay: no sign-in, its own credentials
        r.computers.relay(app);
        ui.forward.mount(app, { published, shell, docket });
        ui.events.mount(app, {
          published,
          shell,
          log,
          ...(options.eventsEvery === undefined ? {} : { eventsEvery: options.eventsEvery }),
          ...(options.eventsFor === undefined ? {} : { eventsFor: options.eventsFor }),
        });
        ui.open.mount(app, { published, shell, log });
        ui.api.mount(app, { routes, published, shell, log });
        return app;
      },
      internal: (docketHost) => {
        const app = Fastify({ logger: false });
        ui.notices.mount(app, services, docketHost);
        return app;
      },
    } satisfies Hub;
  });

const program = Effect.gen(function* hubProgram() {
  const log = yield* Log;
  const http = yield* Http;
  const env = readEnv();
  for (const step of yield* migrate(env)) log.info(`migrated: ${step}`);
  if (!env.queue) {
    return yield* new NotConfigured({
      why: 'AGENTLAB_QUEUE is not set: the hub needs its queue (pushes and asks to companions)',
    });
  }
  const queueConnection = connection(env.queue);
  const queues = new Queues(queueConnection);
  const hub = yield* assemble(env, { background: queues, log });
  const { services } = hub;
  const failing = new Failing(log);
  const senders = {
    push: services.push,
    webpush: services.webpush,
    bark: services.bark,
    askBox: services.companionApi,
  };

  const running = workers(queueConnection, senders, { sync: Effect.runSync });
  // a job cut short goes back in line, not left to stall
  yield* Effect.addFinalizer(() => Effect.promise(() => stopWorkers(running)));
  for (const w of running) {
    w.on('failed', (job, error) => {
      log.warn(`job ${job?.name ?? '?'} ${job?.id ?? ''} failed:`, error.message);
    });
  }
  for (const q of queues.all) {
    const ids = yield* Effect.promise(() => recoverStalled(q));
    if (ids.length) log.info(`stopped by a restart, back in line: ${ids.join(', ')}`);
  }

  // A sensing loop that keeps going whatever one round throws (what it finds becomes jobs).
  const loop = (label: string, everyMs: number, round: () => Promise<void>) =>
    Effect.tryPromise({ try: round, catch: (error) => error }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          failing.worked(label);
        }),
      ),
      Effect.catch((error) =>
        Effect.sync(() => {
          failing.failed(label, error);
        }),
      ),
      Effect.andThen(Effect.sleep(everyMs)),
      Effect.forever,
      Effect.forkScoped,
    );

  // what the push services read: the settings and the record of what was sent, made with the hub
  const pushed = hub.pushed;

  if (env.barkUrl) {
    const watcher = yield* Effect.service(PushWatcherService).pipe(
      Effect.provide(
        PushWatcherService.layer({
          t3: services.t3,
          owner: (p) => ownerOf(services.cluster(), p),
          deliver: (p) => queues.bark(p),
        }).pipe(Layer.provide(pushed)),
      ),
    );
    services.watcher = watcher satisfies WatcherApi;
    yield* loop('phone pings', PING_POLL_MS, () => Effect.runPromise(watcher.round(agentIds(services.cluster()))));
    const alerts = yield* Effect.service(AlertsService).pipe(
      Effect.provide(
        AlertsHubLayer({
          settings: services.push,
          sent: services.sent,
          notices: async () => (await services.host.api.alerts({})).notices,
          admins: () => services.cluster().auth.admins,
          deliver: (p) => queues.bark(p),
        }),
      ),
    );
    yield* loop('homelab alerts', ALERTS_POLL_MS, async () => {
      await Effect.runPromise(alerts.round());
    });
  }

  const pusher = yield* Effect.service(PushPusherService).pipe(
    Effect.provide(
      PushPusherService.layer({
        background: queues,
        cases: (person) => {
          const ctx = as(
            { cluster: services.cluster(), viewer: LOCAL, host: '', display: services.display.load() },
            person,
          );
          // no sign-in to show Docket: only the published port's one person, on Docket's listener for them, gets its rows
          return Promise.resolve(
            waitingCases({ services, ctx, identity: {}, from: '', docket: hub.docket.of(true) }, person),
          );
        },
      }).pipe(Layer.provide(pushed)),
    ),
  );
  // one look at a time, so a change and the sweep never send a case twice
  let looking: Promise<void> = Promise.resolve();
  const look = (): Promise<void> => {
    looking = looking.then(() =>
      Effect.runPromise(
        pusher.round((person, error) => {
          failing.failed(`web push for ${person}`, error);
        }),
      ),
    );
    return looking;
  };
  yield* loop('web push', SWEEP_MS, look);

  // a change of Docket's looks again at once (a burst is one look); the sweep covers the sources that tell nothing yet
  let kicked = false;
  const feed = yield* services.changes.subscribe;
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.gen(function* pushOnChange() {
        yield* PubSub.take(feed);
        if (kicked) return;
        kicked = true;
        after(200, () => {
          kicked = false;
          void look();
        });
      }),
    ),
  );

  yield* loop('channel settings', 30_000, () => services.settings.refresh());
  yield* loop('channel states', 5_000, () => services.settings.refreshStates());

  // the agents' cards are slow to make (the hub keeps them): asked once now, the first page is quick
  void services.agents.summaries(agentIds(services.cluster()));

  // Docket's changes, followed once for every tab; both of its listeners answer from the same database
  const dockets = hub.docket.published ? [hub.docket.main, hub.docket.published] : [hub.docket.main];
  yield* Effect.forkScoped(services.changes.follow('docket', env.docketUrl, dockets));

  yield* http.serve(hub.server(), { host: '0.0.0.0', port: env.port });
  yield* http.serve(hub.internal(new URL(env.docketUrl).hostname), { host: '0.0.0.0', port: env.internalPort });
  log.info(`listening on :${env.port}, Docket's notices on :${env.internalPort}`);
  if (env.publishedOwner && env.publishedAddress) {
    // bound to its own network's address alone: no other container can reach it, so none is taken for its person
    yield* http.serve(hub.server({ published: true }), { host: env.publishedAddress, port: env.publishedPort });
    log.info(`the published port's requests on ${env.publishedAddress}:${env.publishedPort}`);
  } else if (env.publishedOwner)
    log.error('HUB_PUBLISHED_OWNER is set without HUB_PUBLISHED_ADDRESS: not listening for it');
  return yield* Effect.never;
});

if (import.meta.main) {
  runMain(Effect.scoped(program).pipe(Effect.provide(Layer.mergeAll(Log.layer('hub'), Http.layer))));
}
