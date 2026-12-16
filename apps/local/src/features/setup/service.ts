// `agentlab-local --hub … --agent … --code …`, the command the hub's sheet shows: pairs this computer with the hub,
// fetches cloudflared, starts the background service, and waits until the connector address answers through the hub.
// With a saved setup and no code it starts what is saved (or says it already runs).
import { connectorName } from '@agentlab/core/local-rules';
import { mkdir } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { Context, Effect, Layer } from 'effect';
import { existsSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { ConfigStore } from '@/core/config.ts';
import type { ConfigBroken } from '@/core/errors.ts';
import { RunningStore } from '@/core/running.ts';
import { Say } from '@/core/say.ts';
import { DEFAULT_PORT, newToken, paired, type Config } from '@/core/utils/config.ts';
import { NOT_SET_UP } from '@/core/utils/messages.ts';
import type { Running } from '@/core/utils/running.ts';
import { HubService, relayOrigin, type HubRefused, type HubUnreadable } from '@/features/hub/index.ts';
import { ServerService, type ServerFailed } from '@/features/server/index.ts';
import { ServiceManagerService, type ServiceFailed } from '@/features/service/index.ts';
import { TunnelCloudflaredService, type TunnelFailed } from '@/features/tunnel/index.ts';
import { SetupFailed } from './errors.ts';
import { chosen, NOT_PAIRED, same, type Connect } from './utils/connect.ts';

export type ConnectFailed =
  SetupFailed | HubRefused | HubUnreadable | TunnelFailed | ServiceFailed | ServerFailed | ConfigBroken | FsError;

export class SetupService extends Context.Service<
  SetupService,
  {
    // What to share: the flags over what was saved over the defaults; its folders are made when they are not there.
    readonly shared: (
      was: Config | undefined,
      a: Connect,
      home?: string,
    ) => Effect.Effect<Pick<Config, 'level' | 'folders'>, SetupFailed>;
    // Starts the background instance and waits for its first check; what it found decides what is said.
    readonly startBackground: (c: Config) => Effect.Effect<boolean, ServiceFailed>;
    readonly connect: (a: Connect) => Effect.Effect<void, ConnectFailed>;
  }
>()('agentlab/setup/SetupService', {
  make: Effect.gen(function* making() {
    const config = yield* ConfigStore;
    const store = yield* RunningStore;
    const say = yield* Say;
    const relay = yield* HubService;
    const server = yield* ServerService;
    const service = yield* ServiceManagerService;
    const cloudflared = yield* TunnelCloudflaredService;

    const folderReady = (folder: string): Effect.Effect<void, SetupFailed> =>
      Effect.gen(function* readying() {
        if (!existsSync(folder))
          return yield* mkdir(folder, { recursive: true }).pipe(
            Effect.mapError((e) => new SetupFailed({ message: e.message })),
          );
        if (!statSync(folder).isDirectory())
          return yield* new SetupFailed({ message: `${folder} is a file, not a folder` });
      });

    const shared = (was: Config | undefined, a: Connect, home = homedir()) =>
      Effect.gen(function* sharing() {
        const what = chosen(was, a, home);
        for (const folder of what.folders) yield* folderReady(folder);
        return what;
      });

    const startBackground = (c: Config): Effect.Effect<boolean, ServiceFailed> =>
      Effect.gen(function* startingBackground() {
        const since = Date.now();
        yield* say.say('Starting it in the background…');
        const started = yield* service.start();
        const r: Running | undefined = yield* service.settled(since);
        if (r?.phase !== 'up' || !r.address) {
          const why = r?.error || 'It did not say it was up within 5 minutes.';
          yield* say.fail(
            `${why} ${(yield* store.current()) ? 'It keeps trying; ' : ''}agentlab-local status shows how it goes.`,
          );
          return false;
        }
        yield* say.say('Reached it through the hub: it answers with the token and refuses without it.');
        if (c.hub && r.address) yield* say.say(`Connector address: ${r.address}`);
        if (started.note) yield* say.say(started.note);
        yield* say.say(
          started.kind === 'detached'
            ? 'It keeps running in the background. agentlab-local stop ends it.'
            : 'It keeps running in the background and starts again after a restart. agentlab-local stop ends it.',
        );
        return true;
      });

    // the setup to save: the code pairs it (a first time, or again), else what is saved with the flags over it
    const pairedConfig = (saved: Config | undefined, a: Connect): Effect.Effect<Config, ConnectFailed> =>
      Effect.gen(function* pairing() {
        const origin = relayOrigin(a.hub);
        if (!origin)
          return yield* new SetupFailed({
            message: '--hub needs the hub’s address (https://…): copy the command from the hub',
          });
        if (!a.agent) return yield* new SetupFailed({ message: '--agent is missing: copy the command from the hub' });
        const base: Config = saved ?? {
          version: 2,
          name: a.name || connectorName(hostname()),
          level: 'files',
          folders: [],
          port: yield* server.freePort(DEFAULT_PORT),
          token: newToken(),
          hub: '',
          id: '',
        };
        const wants = { ...base, ...(yield* shared(saved, a)), ...(a.name ? { name: a.name } : {}) };
        yield* say.say('Pairing with the hub…');
        // an install from before the relay keeps its token, so the connector the agent has keeps working
        const got = yield* relay.pair(origin, {
          code: a.code,
          agent: a.agent,
          name: wants.name,
          ...(saved ? { token: saved.token } : {}),
        });
        return { ...wants, hub: origin, id: got.id, token: got.token };
      });

    const connect = (a: Connect): Effect.Effect<void, ConnectFailed> =>
      Effect.gen(function* connecting() {
        const saved = yield* config.load();
        if (!a.code && !saved) return yield* new SetupFailed({ message: NOT_SET_UP });
        if (!a.code && saved && !paired(saved)) return yield* new SetupFailed({ message: NOT_PAIRED });
        const c: Config = a.code
          ? yield* pairedConfig(saved, a)
          : { ...(saved as Config), ...(yield* shared(saved, a)), ...(a.name ? { name: a.name } : {}) };
        const running = yield* store.current();
        // nothing changed and it runs: nothing to do
        if (!a.code && saved && same(c, saved) && running?.phase === 'up' && running.address) {
          yield* say.say(`Already running. Connector address: ${running.address}`);
          yield* say.say('Done.');
          return;
        }
        yield* config.save(c);
        if (running) yield* service.stop();
        yield* cloudflared.ensure(say.say);
        if (yield* startBackground(c)) yield* say.say('Done.');
      });

    return { shared, startBackground, connect };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
