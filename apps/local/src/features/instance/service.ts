// The instance itself (`--foreground`, which the background service runs): the server and a quick tunnel in this one
// process. Each time the tunnel opens, its address is reported to the hub's relay and the connector address (the
// relay's) is checked end to end; the report repeats every minute, so the hub knows the computer is there, and the
// check every ten. A tunnel that drops is opened again and its new address reported, so the agent's connector keeps
// working with nothing to do. SIGTERM or SIGINT closes both and leaves nothing behind.
import { REPORT_EVERY_S } from '@agentlab/core/local-rules';
import { Context, Duration, Effect, Layer, Option, Schedule } from 'effect';
import { EvlogLogger, withLogger } from 'evlog/effect';
import { RunningStore } from '@/core/running.ts';
import type { Config } from '@/core/utils/config.ts';
import { paired } from '@/core/utils/config.ts';
import type { Running } from '@/core/utils/running.ts';
import { connectorAddress, HubService } from '@/features/hub/index.ts';
import { ServerService, serverCommand, type ServerFailed } from '@/features/server/index.ts';
import { TunnelCheckService, TunnelService, type Checked, type Opened } from '@/features/tunnel/index.ts';
import { InstanceFailed } from './errors.ts';

const RECHECK_MS = 10 * 60_000; // a working address, checked again
const RETRY = Duration.minutes(1); // a failed check, tried again
const REOPEN = Duration.seconds(15);
const HEARTBEAT = Duration.seconds(REPORT_EVERY_S);
const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

const note = (fields: Record<string, unknown>) =>
  Effect.flatMap(Effect.serviceOption(EvlogLogger), (l) =>
    Effect.sync(() => {
      if (Option.isSome(l)) l.value.set({ local: fields });
    }),
  );

// the first of the stop signals, once it comes
const signalled = Effect.callback<(typeof SIGNALS)[number]>((resume) => {
  const listeners = SIGNALS.map((signal) => {
    const on = () => {
      resume(Effect.succeed(signal));
    };
    process.once(signal, on);
    return [signal, on] as const;
  });
  return Effect.sync(() => {
    for (const [signal, on] of listeners) process.off(signal, on);
  });
});

export class InstanceService extends Context.Service<
  InstanceService,
  {
    // runs until a stop signal comes; `said` is what happened, for the log
    readonly run: (
      c: Config,
      said: (line: string) => Effect.Effect<void>,
    ) => Effect.Effect<void, InstanceFailed | ServerFailed>;
  }
>()('agentlab/instance/InstanceService', {
  make: Effect.gen(function* making() {
    const store = yield* RunningStore;
    const hub = yield* HubService;
    const server = yield* ServerService;
    const tunnel = yield* TunnelService;
    const checking = yield* TunnelCheckService;

    return {
      run: (c, said) =>
        Effect.gen(function* instance() {
          const other = yield* store.current();
          if (other && other.pid !== process.pid)
            return yield* new InstanceFailed({
              message: `it is already running (process ${other.pid}); agentlab-local stop ends it`,
            });
          let state: Running = {
            pid: process.pid,
            startedAt: Date.now(),
            phase: 'starting',
            address: '',
            tunnel: '',
            error: '',
            check: null,
          };
          // a write that fails is a crash, as it always was
          const save = (next: Partial<Running>) =>
            Effect.suspend(() => {
              state = { ...state, ...next };
              return Effect.orDie(store.write(state));
            });
          yield* save({});
          if (!paired(c)) {
            // nothing to report to: the hub's command pairs it. It ends here, so the service does not start it over and over.
            yield* said('not paired with a hub: run the command from the hub’s “Connect your computer” sheet');
            yield* save({ phase: 'failed', error: 'not paired with a hub yet: run the command from the hub’s sheet' });
            return;
          }
          if (c.level === 'terminal')
            yield* said(`Desktop Commander's usage stats are off in ${yield* Effect.orDie(server.telemetryOff())}`);

          // for what calls back from outside an Effect: the bridge's sessions and the tunnel's output
          const heard = (line: string): void => {
            Effect.runSync(said(line));
          };
          let opened: Opened | undefined;
          const connector = connectorAddress(c);

          // tells the hub where the tunnel is now (and what the last check found); false when the hub did not take it
          const tell = (why: string): Effect.Effect<boolean> =>
            Effect.gen(function* telling() {
              if (!opened) return false;
              return yield* hub.report(c, { url: opened.address, why }).pipe(
                Effect.as(true),
                Effect.catch((e) =>
                  Effect.gen(function* refused() {
                    yield* said(`could not tell the hub: ${e.message}`);
                    // a hub that no longer knows this computer will not take it until the command is run again
                    if (e.status === 401 || e.status === 404)
                      yield* save({
                        phase: 'failed',
                        error: `${e.message} (run the command from the hub’s sheet again)`,
                      });
                    return false;
                  }),
                ),
              );
            });

          const check = Effect.gen(function* checkOnce() {
            const checked: Checked = yield* checking.check(connector, c.token);
            yield* note({ address: connector, ok: checked.ok, why: checked.why });
            yield* said(
              checked.ok ? `checked ${connector}: the token is required and works` : `check failed: ${checked.why}`,
            );
            yield* save({ check: checked, phase: checked.ok ? 'up' : 'failed', error: checked.ok ? '' : checked.why });
            return checked;
          }).pipe(withLogger('local.check', { fields: { local: { relay: c.hub } } }));

          // tell the hub, check through it, and tell it what the check found when that is not good
          const announce = Effect.gen(function* announceOnce() {
            if (!(yield* tell(''))) return;
            const checked = yield* check;
            if (!checked.ok) yield* tell(checked.why);
          });

          // open the tunnel, announce it, and open it again whenever it drops
          const keepOpen = Effect.scoped(
            Effect.gen(function* openTunnel() {
              const way = yield* tunnel.open(c, heard);
              opened = way;
              yield* said(`tunnel at ${way.address}`);
              yield* save({ tunnel: way.address, address: connector });
              yield* announce;
              yield* way.exited;
              opened = undefined;
              yield* save({ tunnel: '' });
              yield* said('the tunnel went away; opening it again');
            }),
          ).pipe(
            Effect.tapError((e) =>
              Effect.andThen(
                said(`could not open the tunnel: ${e.message}`),
                save({ phase: 'failed', error: e.message }),
              ),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                opened = undefined;
              }),
            ),
            Effect.ignore,
            Effect.repeat(Schedule.spaced(REOPEN)),
          );

          // every minute: the hub is told it is still here; a failed check is tried again, a working one every ten
          const heartbeat = Effect.gen(function* beat() {
            if (!opened) return;
            if (!state.check) return yield* announce; // the hub did not take the first report
            const due = state.phase === 'failed' || Date.now() - state.check.at >= RECHECK_MS;
            if (due) yield* check;
            yield* tell(state.check.ok ? '' : state.check.why);
          }).pipe(Effect.repeat(Schedule.spaced(HEARTBEAT)), Effect.delay(RETRY));

          yield* Effect.scoped(
            Effect.gen(function* serving() {
              const bridge = yield* server
                .start({
                  host: '127.0.0.1',
                  port: c.port,
                  token: c.token,
                  server: serverCommand(c.level, c.folders),
                  said: heard,
                })
                .pipe(Effect.tapError((e) => save({ phase: 'failed', error: e.message })));
              yield* said(`listening on 127.0.0.1:${bridge.port} (${c.level})`);
              const stopping = Effect.tap(signalled, (signal) => said(`stopping: ${signal}`));
              yield* Effect.raceFirst(
                Effect.all([keepOpen, heartbeat], { concurrency: 'unbounded', discard: true }),
                stopping,
              );
            }),
          );
          yield* Effect.orDie(store.clear());
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
