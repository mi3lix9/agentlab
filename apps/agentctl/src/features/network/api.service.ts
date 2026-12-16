// The Cloudflare API: calls with the account's token, what the config leaves out (zone, account, team), and the session
// every step writes its changes through.
import { Context, Effect, Layer } from 'effect';
import { readFileSync } from 'node:fs';
import type { Cluster } from '@/core/config.ts';
import { Failed, Needs, Util, type Json, type Plan, type UtilApi } from '@/core/util.ts';
import { ApiError } from '@/features/network/errors.ts';
import { named, type Cloud, type CloudflareApi } from './utils/cloud.ts';
import { deniedNeeds } from './utils/denied.ts';
import { obj, objs, pyRepr, s } from './utils/json.ts';
import { neededPermissions, PERMISSIONS, refused } from './utils/permissions.ts';
import { API, type Fetch, type Method, type NetworkFailure } from './utils/types.ts';

export interface NetworkApi {
  // whether the API token file exists
  readonly configured: (cfg: Cluster) => Effect.Effect<boolean>;
  // the API with the config's token (a `fetcher` replaces fetch), after discover
  readonly open: (cfg: Cluster, fetcher?: Fetch) => Effect.Effect<CloudflareApi, NetworkFailure>;
  // the API for a token
  readonly client: (token: string, fetcher?: Fetch) => CloudflareApi;
  // the zone serving `host`: the longest of its parent names this token can see
  readonly zoneOf: (api: CloudflareApi, host: string) => Effect.Effect<Json | null, ApiError>;
  // fill in the zone, account and Zero Trust team the config leaves out (in memory only)
  readonly discover: (cfg: Cluster, api: CloudflareApi) => Effect.Effect<void, NetworkFailure>;
  // a run of the steps over `api`: each step reads first and changes only what differs; on a dry run changes are printed
  readonly session: (cfg: Cluster, api: CloudflareApi, plan: Plan) => Cloud;
  // a change of the account: printed on a dry run, else made (what Cloudflare refuses for lack of a permission is Needs)
  readonly write: (
    cloud: Cloud,
    what: string,
    method: Method,
    path: string,
    body?: unknown,
  ) => Effect.Effect<unknown, NetworkFailure>;
  // the account's Access applications
  readonly apps: (cloud: Cloud) => Effect.Effect<Json[], ApiError>;
  // the people's Access application
  readonly peopleApp: (cloud: Cloud) => Effect.Effect<Json | undefined, ApiError>;
  // whether the account lets every Access application sign in with the client session (read once)
  readonly accountAllowsClientSignIn: (cloud: Cloud) => Effect.Effect<boolean>;
}

export class NetworkApiService extends Context.Service<NetworkApiService, NetworkApi>()(
  'agentlab/network/NetworkApiService',
) {
  static make(util: UtilApi): NetworkApi {
    const client = (token: string, fetcher?: Fetch): CloudflareApi => {
      const call = (method: Method, path: string, body?: unknown): Effect.Effect<unknown, ApiError> =>
        Effect.gen(function* calling() {
          const r = yield* Effect.promise(() =>
            (fetcher ?? fetch)(API + path, {
              method,
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              signal: AbortSignal.timeout(60_000),
            }),
          );
          const text = yield* Effect.promise(() => r.text());
          if (!r.ok) {
            const errors = yield* Effect.sync((): unknown => {
              try {
                return obj(JSON.parse(text))['errors'];
              } catch {
                return r.statusText; // the reason phrase stands in
              }
            });
            return yield* new ApiError({
              message: `Cloudflare ${method} ${path}: HTTP ${r.status} ${pyRepr(errors)}`,
              status: r.status,
            });
          }
          const reply = yield* Effect.sync(() => obj(JSON.parse(text || '{}')));
          if ('success' in reply && !reply['success'])
            return yield* new ApiError({
              message: `Cloudflare ${method} ${path}: ${pyRepr(reply['errors'])}`,
              status: 0,
            });
          return reply['result'] ?? null;
        });
      return {
        token,
        call,
        list: (method, path) => Effect.map(call(method, path), objs),
        object: (method, path, body) => Effect.map(call(method, path, body), obj),
      };
    };

    const configured = (cfg: Cluster): Effect.Effect<boolean> => util.isFile(cfg.cloudflare.api_token_file);

    const zoneOf = (api: CloudflareApi, host: string): Effect.Effect<Json | null, ApiError> =>
      Effect.gen(function* finding() {
        const labels = host.split('.');
        for (let i = 0; i < labels.length - 1; i++) {
          const zones = yield* api.list('GET', `/zones?name=${labels.slice(i).join('.')}`);
          if (zones[0]) return zones[0];
        }
        return null;
      });

    const discover = (cfg: Cluster, api: CloudflareApi): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* discovering() {
        const cf = cfg.cloudflare;
        if (!cf.zone || !cf.account_id) {
          const zone = yield* zoneOf(api, cfg.domain);
          if (zone) {
            cf.zone ||= s(zone['name']);
            cf.account_id ||= s(obj(zone['account'])['id']);
          }
        }
        if (!cf.account_id) {
          const accounts = yield* api.list('GET', '/accounts');
          if (accounts.length !== 1) {
            return yield* new Failed(
              `${cfg.domain} is in no zone this token can see, and the token reaches ${accounts.length} accounts: ` +
                'give the token DNS access to the zone, or set [cloudflare] account_id',
            );
          }
          cf.account_id = s(accounts[0]?.['id']);
        }
        if (cfg.auth.ingress === 'cloudflared' && !cf.zone) {
          return yield* new Failed(`no zone this token can see serves ${cfg.domain}: give the token DNS access to it`);
        }
        if (cfg.auth.mode === 'cloudflare-access' && !cfg.auth.cloudflare.team) {
          const org = yield* api
            .object('GET', `/accounts/${cf.account_id}/access/organizations`)
            .pipe(
              Effect.catchTag('ApiError', (error) =>
                deniedNeeds(
                  error,
                  'the token may not read the Zero Trust organization, which tells agentlab your team name: add ' +
                    `"${PERMISSIONS.org}" to the token in the dashboard (its value stays the same), or set ` +
                    '[auth.cloudflare] team = "<the part before .cloudflareaccess.com>" in cluster.toml',
                ),
              ),
            );
          const team = s(org['auth_domain']).replace(/\.cloudflareaccess\.com$/, '');
          if (!team)
            return yield* new Failed(
              'this account has no Zero Trust organization yet: open one.dash.cloudflare.com once to make it',
            );
          cfg.auth.cloudflare.team = team;
        }
      });

    const open = (cfg: Cluster, fetcher?: Fetch): Effect.Effect<CloudflareApi, NetworkFailure> =>
      Effect.gen(function* opening() {
        if (!(yield* configured(cfg))) {
          return yield* new Needs(
            'a Cloudflare API token is needed: create one (My Profile → API Tokens → Create Token → Custom) with ' +
              `${neededPermissions(cfg)
                .map((k) => PERMISSIONS[k])
                .join('; ')}, then save it with: agentctl secret set cloudflare-api`,
          );
        }
        const token = yield* Effect.sync(() => readFileSync(cfg.cloudflare.api_token_file, 'utf8').trim());
        const api = client(token, fetcher);
        yield* discover(cfg, api);
        return api;
      });

    const session = (cfg: Cluster, api: CloudflareApi, plan: Plan): Cloud => ({
      cfg,
      api,
      plan,
      account: cfg.cloudflare.account_id,
      name: `agentlab-${cfg.name}`,
      readdIdp: false,
      orgSignIn: undefined,
    });

    const write = (
      cloud: Cloud,
      what: string,
      method: Method,
      path: string,
      body?: unknown,
    ): Effect.Effect<unknown, NetworkFailure> =>
      Effect.gen(function* writing() {
        if (cloud.plan.dry) {
          yield* cloud.plan.change(`${what}: ${method} ${path}`);
          return null;
        }
        const result = yield* cloud.api
          .call(method, path, body)
          .pipe(Effect.catchTag('ApiError', (error) => Effect.fail(refused(error, what) ?? error)));
        yield* cloud.plan.change(what);
        return result;
      });

    const apps = (cloud: Cloud): Effect.Effect<Json[], ApiError> =>
      cloud.api.list('GET', `/accounts/${cloud.account}/access/apps`);

    const peopleApp = (cloud: Cloud): Effect.Effect<Json | undefined, ApiError> =>
      Effect.map(apps(cloud), (all) => all.find((a) => a['name'] === named(cloud, '')));

    const accountAllowsClientSignIn = (cloud: Cloud): Effect.Effect<boolean> =>
      Effect.gen(function* reading() {
        if (cloud.orgSignIn === undefined) {
          const org = yield* cloud.api
            .object('GET', `/accounts/${cloud.account}/access/organizations`)
            .pipe(Effect.catch((): Effect.Effect<Json> => Effect.succeed({})));
          cloud.orgSignIn = Boolean(org['allow_authenticate_via_warp']);
        }
        return cloud.orgSignIn;
      });

    return { configured, open, client, zoneOf, discover, session, write, apps, peopleApp, accountAllowsClientSignIn };
  }

  static layer: Layer.Layer<NetworkApiService, never, Util> = Layer.effect(
    NetworkApiService,
    Effect.gen(function* made() {
      return NetworkApiService.of(NetworkApiService.make(yield* Util));
    }),
  );
}
