// The tunnel and how names reach it: its id, its ingress, the token cloudflared reads, the DNS records of a public setup
// and the hostname routes of a private one.
import { Context, Effect, Layer } from 'effect';
import { Failed, isObject, Util, type Json, type UtilApi } from '@/core/util.ts';
import { render } from '@/features/stacks/index.ts';
import { NetworkApiService, type NetworkApi } from './api.service.ts';
import type { Cloud } from './utils/cloud.ts';
import { deniedAs, deniedNeeds } from './utils/denied.ts';
import { obj, objs, s, same } from './utils/json.ts';
import { FRONTEND_CIDR, HUB_CIDR, hostnames, warpOn } from './utils/names.ts';
import { PERMISSIONS } from './utils/permissions.ts';
import { EDGE, type IngressState, type NetworkFailure } from './utils/types.ts';

export interface NetworkTunnel {
  // the id of the cluster's tunnel, '' when there is none
  readonly find: (cloud: Cloud) => Effect.Effect<string, NetworkFailure>;
  // the id of the cluster's tunnel, made when missing
  readonly tunnel: (cloud: Cloud) => Effect.Effect<string, NetworkFailure>;
  // the tunnel sends the public names to the edge
  readonly ingress: (cloud: Cloud, tunnel: string) => Effect.Effect<void, NetworkFailure>;
  // the tunnel does private routing only
  readonly privateIngress: (cloud: Cloud, tunnel: string) => Effect.Effect<void, NetworkFailure>;
  // the tunnel token cloudflared reads
  readonly token: (cloud: Cloud, tunnel: string) => Effect.Effect<void, NetworkFailure>;
  // a CNAME per public name to the tunnel
  readonly dns: (cloud: Cloud, tunnel: string) => Effect.Effect<void, NetworkFailure>;
  // remove the public DNS records agentlab made (by comment, pointing at its tunnel); others stay
  readonly dropPublicDns: (cloud: Cloud, tunnel: string) => Effect.Effect<void, NetworkFailure>;
  // a private hostname route per name; stale agentlab routes go, another owner's route on a name stops setup
  readonly hostnameRoutes: (cloud: Cloud, tunnel: string) => Effect.Effect<void, NetworkFailure>;
  // the tunnel IP route of the T3 desktop's frontend (the edge's address): made for the WARP route, else agentlab's own goes
  readonly ipRoute: (cloud: Cloud, tunnel: string) => Effect.Effect<void, NetworkFailure>;
  // back to public: agentlab's own private hostname routes (by comment) go; anyone else's stay
  readonly dropHostnameRoutes: (cloud: Cloud) => Effect.Effect<void, NetworkFailure>;
  // 'private' (404-only, warp-routing on), 'public' (hostnames on the tunnel), or '' (no tunnel/config yet)
  readonly currentIngress: (cloud: Cloud, tunnel: string) => Effect.Effect<IngressState, NetworkFailure>;
}

export class NetworkTunnelService extends Context.Service<NetworkTunnelService, NetworkTunnel>()(
  'agentlab/network/NetworkTunnelService',
) {
  static make(util: UtilApi, api: NetworkApi): NetworkTunnel {
    const find = (cloud: Cloud): Effect.Effect<string, NetworkFailure> =>
      Effect.map(
        cloud.api.list('GET', `/accounts/${cloud.account}/cfd_tunnel?name=${cloud.name}&is_deleted=false`),
        (found) => (found[0] ? s(found[0]['id']) : ''),
      );

    const tunnel = (cloud: Cloud): Effect.Effect<string, NetworkFailure> =>
      Effect.gen(function* tunneling() {
        const found = yield* find(cloud);
        if (found) return found;
        const made = yield* api.write(
          cloud,
          `create tunnel ${cloud.name}`,
          'POST',
          `/accounts/${cloud.account}/cfd_tunnel`,
          {
            name: cloud.name,
            config_src: 'cloudflare',
          },
        );
        return isObject(made) ? s(made['id']) : '<new tunnel id>';
      });

    // the hostname and service of each ingress rule
    const ingressRules = (config: Json): Json[] =>
      objs(config['ingress']).map((r) =>
        Object.fromEntries(['hostname', 'service'].filter((k) => r[k]).map((k) => [k, r[k]])),
      );

    const ingress = (cloud: Cloud, tunnelId: string): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* routing() {
        const want: Json[] = [
          ...hostnames(cloud.cfg).map((h) => ({ hostname: h, service: EDGE })),
          { service: 'http_status:404' },
        ];
        const path = `/accounts/${cloud.account}/cfd_tunnel/${tunnelId}/configurations`;
        const current = tunnelId.startsWith('<') ? {} : yield* cloud.api.object('GET', path);
        const have = ingressRules(obj(current['config']));
        if (!same(have, want)) {
          yield* api.write(
            cloud,
            `set the tunnel to send ${hostnames(cloud.cfg).join(', ')} to the edge`,
            'PUT',
            path,
            { config: { ingress: want } },
          );
        }
      });

    const privateIngress = (cloud: Cloud, tunnelId: string): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* routing() {
        const want = { ingress: [{ service: 'http_status:404' }], 'warp-routing': { enabled: true } };
        const path = `/accounts/${cloud.account}/cfd_tunnel/${tunnelId}/configurations`;
        const current = tunnelId.startsWith('<') ? {} : yield* cloud.api.object('GET', path);
        const have = obj(current['config']);
        if (!same(ingressRules(have), want.ingress) || !obj(have['warp-routing'])['enabled']) {
          yield* api.write(cloud, 'set the tunnel to private routing only (no public hostnames)', 'PUT', path, {
            config: want,
          });
        }
      });

    const token = (cloud: Cloud, tunnelId: string): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* saving() {
        const path = `${cloud.cfg.data}/secrets/cloudflare-tunnel.token`;
        if (tunnelId.startsWith('<')) {
          yield* cloud.plan.change(`save the tunnel token to ${path}`);
          return;
        }
        const value = s(yield* cloud.api.call('GET', `/accounts/${cloud.account}/cfd_tunnel/${tunnelId}/token`));
        if (cloud.plan.dry) {
          if (!(yield* util.isFile(path))) yield* cloud.plan.change(`save the tunnel token to ${path}`);
          return;
        }
        if (yield* util.writeIfChanged(path, value, 0o600))
          yield* cloud.plan.change(`saved the tunnel token to ${path} (cloudflared reads it)`);
      });

    const dns = (cloud: Cloud, tunnelId: string): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* recording() {
        const zoneName = cloud.cfg.cloudflare.zone;
        const zones = yield* cloud.api.list('GET', `/zones?name=${zoneName}`);
        if (!zones[0]) return yield* new Failed(`zone ${zoneName} not found for this API token`);
        const zone = s(zones[0]['id']);
        const target = `${tunnelId}.cfargotunnel.com`;
        for (const host of hostnames(cloud.cfg)) {
          const records = yield* cloud.api.list('GET', `/zones/${zone}/dns_records?name=${host}`);
          const body = { type: 'CNAME', name: host, content: target, proxied: true, comment: cloud.name };
          if (records.some((r) => r['type'] === 'CNAME' && r['content'] === target && r['proxied'])) continue;
          const first = records[0];
          if (first) {
            if (records.length > 1 || first['type'] !== 'CNAME') {
              return yield* new Failed(
                `${host} already has DNS records that are not this tunnel's CNAME; remove them first`,
              );
            }
            yield* api.write(
              cloud,
              `point ${host} at the tunnel`,
              'PUT',
              `/zones/${zone}/dns_records/${s(first['id'])}`,
              body,
            );
          } else {
            yield* api.write(cloud, `add DNS ${host} -> tunnel`, 'POST', `/zones/${zone}/dns_records`, body);
          }
        }
      });

    const dropPublicDns = (cloud: Cloud, tunnelId: string): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* dropping() {
        const zoneName = cloud.cfg.cloudflare.zone;
        const zones = zoneName ? yield* cloud.api.list('GET', `/zones?name=${zoneName}`) : [];
        if (!zones[0]) return;
        const zone = s(zones[0]['id']);
        const target = `${tunnelId}.cfargotunnel.com`;
        for (const r of yield* cloud.api.list('GET', `/zones/${zone}/dns_records?per_page=500`)) {
          if (r['comment'] === cloud.name && r['content'] === target) {
            yield* api.write(
              cloud,
              `remove the public DNS record ${s(r['name'])}`,
              'DELETE',
              `/zones/${zone}/dns_records/${s(r['id'])}`,
            );
          }
        }
      });

    const hostnameRoutes = (cloud: Cloud, tunnelId: string): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* routing() {
        const path = `/accounts/${cloud.account}/zerotrust/routes/hostname`;
        const routes = yield* cloud.api
          .list('GET', path)
          .pipe(
            Effect.catchTag('ApiError', (error) =>
              deniedNeeds(error, `the token may not manage tunnel hostname routes: add "${PERMISSIONS.routes}"`),
            ),
          );
        const hosts = render.privateNames(cloud.cfg);
        for (const host of hosts) {
          const sameHost = routes.filter((r) => r['hostname'] === host);
          if (sameHost.some((r) => r['tunnel_id'] === tunnelId)) continue;
          if (sameHost.some((r) => r['comment'] !== cloud.name)) {
            return yield* new Failed(
              `${host} already has a hostname route to another tunnel (not agentlab's): remove it first`,
            );
          }
          for (const r of sameHost)
            yield* api.write(cloud, `remove the old route for ${host}`, 'DELETE', `${path}/${s(r['id'])}`);
          yield* api.write(cloud, `route ${host} over the tunnel (private hostname)`, 'POST', path, {
            hostname: host,
            tunnel_id: tunnelId,
            comment: cloud.name,
          });
        }
        for (const r of routes) {
          if (r['comment'] === cloud.name && !hosts.includes(s(r['hostname']))) {
            yield* api.write(cloud, `remove the route for ${s(r['hostname'])}`, 'DELETE', `${path}/${s(r['id'])}`);
          }
        }
      });

    // The edge's two addresses as tunnel IP routes (the T3 desktop reaches its frontend and the hub on them directly): made
    // when the cluster serves the desktop over WARP, removed when it no longer does. Only agentlab's own (by comment) is touched.
    const ipRoute = (cloud: Cloud, tunnelId: string): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* routing() {
        const path = `/accounts/${cloud.account}/teamnet/routes`;
        const wanted = warpOn(cloud.cfg);
        const listed = cloud.api.list('GET', `${path}?is_deleted=false`);
        const routes = wanted
          ? yield* listed.pipe(
              Effect.catchTag('ApiError', (error) =>
                deniedNeeds(error, `the token may not manage tunnel IP routes: add "${PERMISSIONS.routes}"`),
              ),
            )
          : // a token that never needed it is not asked for it
            yield* listed.pipe(Effect.catchTag('ApiError', (error) => deniedAs(error, [] as Json[])));
        for (const [cidr, what] of [
          [FRONTEND_CIDR, 'T3 desktop frontend'],
          [HUB_CIDR, 'hub for the T3 desktop'],
        ] as const) {
          const here = routes.filter((r) => r['network'] === cidr);
          if (wanted && here.some((r) => r['tunnel_id'] === tunnelId)) continue;
          if (wanted && here.some((r) => r['comment'] !== cloud.name)) {
            return yield* new Failed(`${cidr} already has a tunnel route that is not agentlab's: remove it first`);
          }
          for (const r of here.filter((x) => x['comment'] === cloud.name)) {
            yield* api.write(cloud, `remove the old IP route for ${cidr}`, 'DELETE', `${path}/${s(r['id'])}`);
          }
          if (wanted) {
            yield* api.write(cloud, `route ${cidr} over the tunnel (${what})`, 'POST', path, {
              network: cidr,
              tunnel_id: tunnelId,
              comment: cloud.name,
            });
          }
        }
      });

    const dropHostnameRoutes = (cloud: Cloud): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* dropping() {
        const path = `/accounts/${cloud.account}/zerotrust/routes/hostname`;
        const routes = yield* cloud.api
          .list('GET', path)
          .pipe(Effect.catchTag('ApiError', (error) => deniedAs(error, undefined)));
        if (routes === undefined) return;
        for (const r of routes) {
          if (r['comment'] === cloud.name)
            yield* api.write(
              cloud,
              `remove the private route for ${s(r['hostname'])}`,
              'DELETE',
              `${path}/${s(r['id'])}`,
            );
        }
      });

    const currentIngress = (cloud: Cloud, tunnelId: string): Effect.Effect<IngressState, NetworkFailure> =>
      Effect.gen(function* reading() {
        if (tunnelId.startsWith('<')) return '';
        const got = yield* cloud.api
          .object('GET', `/accounts/${cloud.account}/cfd_tunnel/${tunnelId}/configurations`)
          .pipe(Effect.catchTag('ApiError', () => Effect.succeed(undefined)));
        if (got === undefined) return '';
        const conf = obj(got['config']);
        if (objs(conf['ingress']).some((r) => r['hostname'])) return 'public';
        return obj(conf['warp-routing'])['enabled'] ? 'private' : '';
      });

    return {
      find,
      tunnel,
      ingress,
      privateIngress,
      token,
      dns,
      dropPublicDns,
      hostnameRoutes,
      ipRoute,
      dropHostnameRoutes,
      currentIngress,
    };
  }

  static layer: Layer.Layer<NetworkTunnelService, never, Util | NetworkApiService> = Layer.effect(
    NetworkTunnelService,
    Effect.gen(function* made() {
      return NetworkTunnelService.of(NetworkTunnelService.make(yield* Util, yield* NetworkApiService));
    }),
  );
}
