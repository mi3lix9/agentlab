// NetBird sign-in: the person behind a request is found from the NetBird peer it came from, by asking the management API
// (peers and users, with the gate's token). The read is cached for TTL_MS, so a removed user or device loses access
// within that time; an address the cache doesn't know is looked up again (at most every MISS_GAP_MS), so a new device
// works within seconds. When the API can't be read the request is refused, never allowed.
import {
  lastForwarded,
  readDirectory,
  whoIs,
  type Directory,
  type Fetcher,
  type Who,
} from '@agentlab/platform/netbird';
import type { Logger } from '@agentlab/platform/log';
import { Context, Deferred, Effect, Layer } from 'effect';
import { NetbirdUnavailable } from './errors.ts';
import type { SessionsSecrets } from './secrets.service.ts';
import type { Config } from './utils/config.ts';

export const TTL_MS = 30_000;
export const MISS_GAP_MS = 5000;
const RETRY_GAP_MS = 2000; // after a failed read the next one waits, so a down API isn't hammered by every request

export type Found = Who | { ok: 'unavailable'; why: string };

export interface SessionsNetbird {
  // the person behind the request, from its X-Forwarded-For (the edge's last entry is the peer's address)
  readonly who: (cfg: Config, forwardedFor: string | undefined) => Effect.Effect<Found>;
}

export interface NetbirdOptions {
  fetch?: Fetcher;
  now?: () => number; // ms
}

export class SessionsNetbirdService extends Context.Service<SessionsNetbirdService, SessionsNetbird>()(
  'agentlab/sessions/SessionsNetbirdService',
) {
  static make(secrets: SessionsSecrets | undefined, log: Logger, options: NetbirdOptions = {}): SessionsNetbird {
    const now = options.now ?? Date.now;
    let snapshot: { directory: Directory; url: string; token: string } | undefined;
    let loading: Deferred.Deferred<Directory, NetbirdUnavailable> | undefined;
    let failed: { at: number; why: string } | undefined;

    const read = (url: string, token: string): Effect.Effect<Directory, NetbirdUnavailable> =>
      Effect.tryPromise({
        try: () => readDirectory(url, token, options.fetch, now),
        catch: (error) =>
          new NetbirdUnavailable({
            why: error instanceof Error ? error.message : 'the NetBird API could not be read',
          }),
      });

    // one read at a time: concurrent requests wait for the one under way
    const load = (url: string, token: string): Effect.Effect<Directory, NetbirdUnavailable> =>
      Effect.gen(function* loadOnce() {
        if (loading) return yield* Deferred.await(loading);
        const shared = yield* Deferred.make<Directory, NetbirdUnavailable>();
        loading = shared;
        return yield* read(url, token).pipe(
          Effect.tap((directory) =>
            Effect.sync(() => {
              snapshot = { directory, url, token };
              failed = undefined;
            }),
          ),
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              loading = undefined;
              return Deferred.done(shared, exit);
            }),
          ),
        );
      });

    // the cached read when it still counts, else a fresh one; fails when there is none to be had
    const directoryFor = (url: string, token: string, address: string): Effect.Effect<Directory, NetbirdUnavailable> =>
      Effect.gen(function* finding() {
        const current = snapshot?.url === url && snapshot.token === token ? snapshot.directory : undefined;
        const age = current ? now() - current.at : Number.POSITIVE_INFINITY;
        const unknown = current !== undefined && !current.peers.has(address);
        if (current && age < TTL_MS && !(unknown && age >= MISS_GAP_MS)) return current;
        if (failed && now() - failed.at < RETRY_GAP_MS) {
          if (current && age < TTL_MS) return current; // an address the cache lacks is refused as no peer
          return yield* new NetbirdUnavailable({ why: failed.why });
        }
        return yield* load(url, token).pipe(
          Effect.catch((error) =>
            Effect.gen(function* failing() {
              failed = { at: now(), why: error.why };
              log.warn(`NetBird: ${error.why}`);
              if (current && age < TTL_MS) return current;
              return yield* error;
            }),
          ),
        );
      });

    return {
      who: (cfg, forwardedFor) =>
        Effect.gen(function* resolving() {
          const address = lastForwarded(forwardedFor);
          if (!address) {
            return { ok: false, why: 'unknown-peer', email: '', detail: 'the request has no source address' };
          }
          const token = secrets?.get('netbirdToken') ?? '';
          if (!token) return { ok: 'unavailable', why: 'no NetBird token in GATE_SECRETS' };
          return yield* directoryFor(cfg.netbird.managementUrl, token, address).pipe(
            Effect.map((directory): Found => whoIs(directory, address, cfg.netbird.rules)),
            Effect.catch((error) => Effect.succeed<Found>({ ok: 'unavailable', why: error.why })),
          );
        }),
    };
  }

  static layer(netbird: SessionsNetbird): Layer.Layer<SessionsNetbirdService> {
    return Layer.succeed(SessionsNetbirdService, netbird);
  }
}
