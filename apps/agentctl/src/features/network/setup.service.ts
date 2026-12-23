// `agentctl cloudflare setup` and the parts of it apply repeats: the tunnel, DNS or hostname routes, Access, Gateway and
// the HTTPS rollout, each step reading first and changing only what differs. Make before break: the new way in exists
// before the tunnel switches; the old way's leftovers go last.
import { Context, Effect, Layer } from 'effect';
import { readFileSync } from 'node:fs';
import { parseToml, privateHttps, privateNetwork, type Cluster } from '@/core/config.ts';
import { Failed, Needs, Util, type Json, type Plan, type UtilApi } from '@/core/util.ts';
import * as tomledit from '@/core/utils/tomledit.ts';
import { render } from '@/features/stacks/index.ts';
import { NetworkAccessService, type NetworkAccess } from './access.service.ts';
import { NetworkApiService, type NetworkApi } from './api.service.ts';
import { NetworkClientService, type NetworkClient } from './client.service.ts';
import { HttpsNotReady } from '@/features/network/errors.ts';
import { NetworkGateService, type NetworkGate } from './gate.service.ts';
import { NetworkGatewayService, type NetworkGateway } from './gateway.service.ts';
import { NetworkHttpsService, type NetworkHttps } from './https.service.ts';
import { NetworkPermissionsService, type NetworkPermissions } from './permissions.service.ts';
import { NetworkProbeService, type NetworkProbe } from './probe.service.ts';
import { NetworkTunnelService, type NetworkTunnel } from './tunnel.service.ts';
import type { Cloud } from './utils/cloud.ts';
import { obj } from './utils/json.ts';
import { CERT_WAIT, hostnames, pairHosts, people } from './utils/names.ts';
import type { Fetch, NetworkFailure } from './utils/types.ts';

export interface NetworkSetup {
  // set up Cloudflare for the cluster's auth and network
  readonly setup: (
    cfg: Cluster,
    plan: Plan,
    configPath: string,
    fetcher?: Fetch,
    readdIdp?: boolean,
  ) => Effect.Effect<void, NetworkFailure>;
  // after apply: once the edge's certificate is trusted, add 443 to the people's app and start redirecting HTTP
  readonly finishHttps: (
    cfg: Cluster,
    plan: Plan,
    fetcher?: Fetch,
    wait?: number,
  ) => Effect.Effect<void, NetworkFailure | HttpsNotReady>;
  // on apply, once `cloudflare setup` has created them: the Access policy equal to owners + admins; on private, the
  // Gateway rules and the hostname routes (a name added since, like Bark's) in step
  readonly syncPeople: (cfg: Cluster, plan: Plan, fetcher?: Fetch) => Effect.Effect<void, NetworkFailure>;
  // the account's identity providers
  readonly identityProviders: (cfg: Cluster, fetcher?: Fetch) => Effect.Effect<Json[], NetworkFailure>;
  // write discovered values into cluster.toml (the gate reads team and audience from there)
  readonly remember: (
    cloud: Cloud,
    configPath: string,
    values: [string, string, string][],
  ) => Effect.Effect<void, NetworkFailure>;
}

export class NetworkSetupService extends Context.Service<NetworkSetupService, NetworkSetup>()(
  'agentlab/network/NetworkSetupService',
) {
  static make(
    util: UtilApi,
    api: NetworkApi,
    tunnels: NetworkTunnel,
    access: NetworkAccess,
    https: NetworkHttps,
    gate: NetworkGate,
    gateway: NetworkGateway,
    client: NetworkClient,
    permissions: NetworkPermissions,
    probe: NetworkProbe,
  ): NetworkSetup {
    // the cluster's tunnel id, '' when there is none or Cloudflare would not say
    const knownTunnel = (cloud: Cloud, tunneled: boolean): Effect.Effect<string> =>
      tunneled ? tunnels.find(cloud).pipe(Effect.catch(() => Effect.succeed(''))) : Effect.succeed('');

    // The preflight's gaps, plus a note when an earlier run left the tunnel switched without its way in.
    const stuckMessage = (cloud: Cloud, tunnel: string, gaps: string[]): Effect.Effect<string, NetworkFailure> =>
      Effect.gen(function* explaining() {
        const msg = `before Cloudflare can be set up: ${gaps.join('; ')}. Edited tokens keep their value. Then run agentctl setup again.`;
        if (!tunnel) return msg;
        const now = yield* tunnels.currentIngress(cloud, tunnel);
        if (privateNetwork(cloud.cfg) && now === 'private') {
          return (
            `${msg} Right now the agents are not reachable: an earlier run already switched the tunnel to private. The ` +
            'next run finishes the private setup; to have the public sign-in page back meanwhile, set ' +
            '[auth.cloudflare] network = "public" and run agentctl cloudflare setup.'
          );
        }
        if (now === 'public')
          return `${msg} Nothing was changed: the current public sign-in page keeps working until then.`;
        return msg;
      });

    const remember = (
      cloud: Cloud,
      configPath: string,
      values: [string, string, string][],
    ): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* remembering() {
        const text = yield* Effect.sync(() => readFileSync(configPath, 'utf8'));
        const current = yield* Effect.try({ try: () => parseToml(text, configPath), catch: (e) => e as Failed });
        let next = text;
        for (const [section, key, value] of values) {
          const [head = '', sub] = section.split('.');
          const top = obj(current[head]);
          const table = sub ? obj(top[sub]) : top;
          if (!value || table[key] === value) continue;
          if (cloud.plan.dry) {
            yield* cloud.plan.change(`write [${section}] ${key} = ${value} into ${configPath}`);
            continue;
          }
          next = tomledit.setKey(next, section, key, value);
          yield* cloud.plan.change(`wrote [${section}] ${key} into ${configPath}`);
        }
        if (next !== text) yield* util.editKeeping(configPath, next);
      });

    const setup = (
      cfg: Cluster,
      plan: Plan,
      configPath: string,
      fetcher?: Fetch,
      readdIdp = false,
    ): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* setting() {
        if (cfg.auth.ingress !== 'cloudflared' && cfg.auth.mode !== 'cloudflare-access') {
          return yield* new Failed(`nothing to set up: auth.mode is ${cfg.auth.mode} with ${cfg.auth.ingress} ingress`);
        }
        const cloud = api.session(cfg, yield* api.open(cfg, fetcher), plan);
        cloud.readdIdp = readdIdp;
        const priv = privateNetwork(cfg);
        const tunneled = cfg.auth.ingress === 'cloudflared';
        const isAccess = cfg.auth.mode === 'cloudflare-access';
        const gaps = yield* permissions.preflight(cloud);
        if (gaps.length) return yield* new Needs(yield* stuckMessage(cloud, yield* knownTunnel(cloud, tunneled), gaps));
        yield* client.prerequisites(cloud).pipe(
          Effect.catch((error) =>
            error instanceof Needs
              ? Effect.gen(function* stuck() {
                  return yield* new Needs(
                    yield* stuckMessage(cloud, yield* knownTunnel(cloud, tunneled), [error.message]),
                  );
                })
              : Effect.fail(error),
          ),
        );
        yield* client.frontendEntries(cloud);
        const tunnel = tunneled ? yield* tunnels.tunnel(cloud) : '';
        // Make before break: the new way in exists before the tunnel switches; the old way's leftovers go last.
        if (tunneled) {
          if (priv) {
            yield* tunnels.hostnameRoutes(cloud, tunnel);
            yield* tunnels.ipRoute(cloud, tunnel);
          } else yield* tunnels.dns(cloud, tunnel);
        }
        const cf = cfg.cloudflare;
        const found: [string, string, string][] = [
          ['cloudflare', 'account_id', cf.account_id],
          ['cloudflare', 'zone', cf.zone],
        ];
        const isHttps = privateHttps(cfg);
        let port443 = false;
        if (isAccess) {
          if (!isHttps && !plan.dry) yield* https.markLive(cloud, false); // the redirect stops before Access stops covering 443
          const auth = cfg.auth.cloudflare;
          // the sign-in app and the gate's client must exist before 443 joins the people's app
          const peopleApp = yield* access.access(cloud, isHttps);
          auth.audience = peopleApp.aud || auth.audience;
          port443 = peopleApp.port_443;
          if (priv) {
            yield* access.enrollment(cloud, yield* access.peoplePolicy(cloud));
            const seen = yield* gateway.rules(cloud);
            yield* util.say(`  Gateway: agentlab's rule sits ahead of the account's ${seen.rules} own`);
          } else {
            yield* gateway.dropRules(cloud);
          }
          found.push(['auth.cloudflare', 'team', auth.team], ['auth.cloudflare', 'audience', auth.audience]);
        }
        if (tunneled) {
          if (priv) yield* tunnels.privateIngress(cloud, tunnel);
          else yield* tunnels.ingress(cloud, tunnel);
          yield* tunnels.token(cloud, tunnel);
        }
        yield* remember(cloud, configPath, found);
        if (isAccess && (priv || (cfg.auth.cloudflare.require_warp && !pairHosts(cfg).length))) {
          yield* access.dropAppsBypass(cloud); // a Bypass app left from a public setup would be a way around the client
        }
        if (tunneled) {
          if (priv) yield* tunnels.dropPublicDns(cloud, tunnel);
          else {
            yield* tunnels.dropHostnameRoutes(cloud);
            yield* tunnels.ipRoute(cloud, tunnel);
          }
        }
        if (isAccess && isHttps && !plan.dry) yield* https.markLive(cloud, true);
        if (isAccess && !isHttps) yield* https.dropSignIn(cloud);
        let where = priv ? 'private: Cloudflare One client only' : 'public sign-in page';
        if (isHttps) where += port443 ? ', HTTPS' : ', HTTPS once the edge has its certificate (agentctl apply)';
        const names = priv ? render.privateNames(cfg) : hostnames(cfg);
        yield* util.say(
          `  Cloudflare: ${names.join(', ')} -> tunnel ${cloud.name} (${where}); ${people(cfg).length} people may sign in`,
        );
      });

    const finishHttps = (
      cfg: Cluster,
      plan: Plan,
      fetcher?: Fetch,
      wait = CERT_WAIT,
    ): Effect.Effect<void, NetworkFailure | HttpsNotReady> =>
      Effect.gen(function* finishing() {
        if (!privateHttps(cfg) || !(yield* api.configured(cfg)) || plan.dry) return;
        if (!(yield* gate.secret(cfg, 'client_id')) || !(yield* gate.secret(cfg, 'client_secret'))) {
          yield* util.say('  HTTPS: the sign-in application is not set up yet: run agentctl cloudflare setup');
          return;
        }
        const cloud = api.session(cfg, yield* api.open(cfg, fetcher), plan);
        const apps = yield* api.apps(cloud);
        if (!apps.some((a) => a['name'] === cloud.name)) return;
        // deleted by hand: 443 may not join (HTTPS refuses it), setup makes it again
        if (!(yield* gate.facts(cloud, apps)).sign_in)
          return yield* new HttpsNotReady({ message: 'the sign-in app is missing; run `agentctl cloudflare setup`' });
        const deadline = (yield* util.monotonic) + wait;
        let ready = yield* https.ready(cloud);
        while (!ready && (yield* util.monotonic) < deadline) {
          yield* util.sleep(10);
          ready = yield* https.ready(cloud);
        }
        if (!ready) {
          const why = (yield* probe.edgeCertificate(cfg.domain))[1];
          yield* util.say(
            `  HTTPS: the edge has no trusted certificate for ${cfg.domain} yet (${why}); plain HTTP keeps ` +
              'working. The edge log says why (docker logs of the edge); agentctl apply tries again.',
          );
          return;
        }
        yield* access.access(cloud, false, true);
        yield* https.markLive(cloud, true);
      });

    const syncPeople = (cfg: Cluster, plan: Plan, fetcher?: Fetch): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* syncing() {
        if (cfg.auth.mode !== 'cloudflare-access' || !(yield* api.configured(cfg))) return;
        const cloud = api.session(cfg, yield* api.open(cfg, fetcher), plan);
        const policies = yield* cloud.api.list('GET', `/accounts/${cloud.account}/access/policies`);
        if (!policies.some((p) => p['name'] === cloud.name)) return;
        yield* access.peoplePolicy(cloud);
        if (!privateNetwork(cfg)) return;
        // an apply or update never stops here; `cloudflare setup` shows the details
        yield* gateway
          .rules(cloud)
          .pipe(Effect.catch((error) => util.warn(`Gateway rules not updated: ${error.message}`)));
        yield* Effect.gen(function* routing() {
          const tunnel = yield* tunnels.find(cloud);
          if (tunnel) {
            yield* tunnels.hostnameRoutes(cloud, tunnel);
            yield* tunnels.ipRoute(cloud, tunnel);
          }
        }).pipe(Effect.catch((error) => util.warn(`tunnel routes not updated: ${error.message}`)));
      });

    const identityProviders = (cfg: Cluster, fetcher?: Fetch): Effect.Effect<Json[], NetworkFailure> =>
      Effect.gen(function* listing() {
        const cloudflare = yield* api.open(cfg, fetcher);
        return yield* cloudflare.list('GET', `/accounts/${cfg.cloudflare.account_id}/access/identity_providers`);
      });

    return { setup, finishHttps, syncPeople, identityProviders, remember };
  }

  static layer: Layer.Layer<
    NetworkSetupService,
    never,
    | Util
    | NetworkApiService
    | NetworkTunnelService
    | NetworkAccessService
    | NetworkHttpsService
    | NetworkGateService
    | NetworkGatewayService
    | NetworkClientService
    | NetworkPermissionsService
    | NetworkProbeService
  > = Layer.effect(
    NetworkSetupService,
    Effect.gen(function* made() {
      return NetworkSetupService.of(
        NetworkSetupService.make(
          yield* Util,
          yield* NetworkApiService,
          yield* NetworkTunnelService,
          yield* NetworkAccessService,
          yield* NetworkHttpsService,
          yield* NetworkGateService,
          yield* NetworkGatewayService,
          yield* NetworkClientService,
          yield* NetworkPermissionsService,
          yield* NetworkProbeService,
        ),
      );
    }),
  );
}
