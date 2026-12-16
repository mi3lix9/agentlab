// What the API token may do: the read-only check before a setup changes anything, and the probes doctor shows.
import { Context, Effect, Layer } from 'effect';
import { privateNetwork, type Cluster } from '@/core/config.ts';
import { Failed, type Json } from '@/core/util.ts';
import { NetworkApiService, type NetworkApi } from './api.service.ts';
import type { Cloud, CloudflareApi } from './utils/cloud.ts';
import { deniedAs } from './utils/denied.ts';
import { objs, s } from './utils/json.ts';
import { lackingEdit, neededPermissions, PERMISSIONS } from './utils/permissions.ts';
import type { Fetch, NetworkFailure, PermissionKey } from './utils/types.ts';

export interface NetworkPermissions {
  // the names of the token's permission groups, or null when the token may not read itself (the usual case)
  readonly ownGroups: (api: CloudflareApi, account: string) => Effect.Effect<string[] | null, NetworkFailure>;
  // areas the token may read but provably not change; [] when its permission list is unreadable
  readonly missingEdit: (
    api: CloudflareApi,
    account: string,
    keys: PermissionKey[],
  ) => Effect.Effect<PermissionKey[], NetworkFailure>;
  // read-only check of everything the run needs, before any change (dry runs too): the gaps, each with its fix
  readonly preflight: (cloud: Cloud) => Effect.Effect<string[], NetworkFailure>;
  // true when Cloudflare accepts the token (user tokens and account-owned tokens verify at different paths)
  readonly verify: (api: CloudflareApi, account: string) => Effect.Effect<boolean, NetworkFailure>;
  // read-only probes of what the token may do, for doctor: [capability, ok]; can't prove Edit
  readonly probe: (cfg: Cluster, fetcher?: Fetch) => Effect.Effect<[PermissionKey, boolean][] | null, NetworkFailure>;
}

export class NetworkPermissionsService extends Context.Service<NetworkPermissionsService, NetworkPermissions>()(
  'agentlab/network/NetworkPermissionsService',
) {
  static make(api: NetworkApi): NetworkPermissions {
    // the typed failure of a call stands for "no" (anything worse is a defect and passes)
    const orNothing = <A>(effect: Effect.Effect<A, NetworkFailure>): Effect.Effect<A | undefined> =>
      effect.pipe(Effect.catch(() => Effect.succeed(undefined)));

    const ownGroups = (cloudflare: CloudflareApi, account: string): Effect.Effect<string[] | null, NetworkFailure> =>
      Effect.gen(function* reading() {
        const places: [string, string | null][] = [
          ['/user/tokens/verify', '/user/tokens/{}'],
          [`/accounts/${account}/tokens/verify`, null],
        ];
        for (const [verify, read] of places) {
          const verified = yield* orNothing(cloudflare.object('GET', verify));
          const tokenId = verified === undefined ? '' : s(verified['id']);
          if (!tokenId) continue;
          const paths = [...(read ? [read.replace('{}', tokenId)] : []), `/accounts/${account}/tokens/${tokenId}`];
          for (const path of paths) {
            const me: Json | undefined = yield* orNothing(cloudflare.object('GET', path));
            if (me === undefined) continue;
            return objs(me['policies']).flatMap((p) =>
              objs(p['permission_groups']).map((g) => s(g['name']).toLowerCase()),
            );
          }
        }
        return null;
      });

    const missingEdit = (
      cloudflare: CloudflareApi,
      account: string,
      keys: PermissionKey[],
    ): Effect.Effect<PermissionKey[], NetworkFailure> =>
      Effect.map(ownGroups(cloudflare, account), (groups) => lackingEdit(groups, keys));

    const preflight = (cloud: Cloud): Effect.Effect<string[], NetworkFailure> =>
      Effect.gen(function* preflighting() {
        const gaps: string[] = [];
        const { cfg, account } = cloud;
        const priv = privateNetwork(cfg);
        const warp = priv || cfg.auth.cloudflare.require_warp;
        const reads: [PermissionKey, string][] = [];
        if (cfg.auth.ingress === 'cloudflared') {
          reads.push(['tunnels', `/accounts/${account}/cfd_tunnel?per_page=1`]);
          if (cfg.cloudflare.zone) reads.push(['dns', `/zones?name=${cfg.cloudflare.zone}`]);
        }
        if (cfg.auth.mode === 'cloudflare-access') {
          reads.push(
            ['access', `/accounts/${account}/access/apps`],
            ['access', `/accounts/${account}/access/policies`],
            ['idps', `/accounts/${account}/access/identity_providers`],
          );
        }
        if (priv)
          reads.push(
            ['routes', `/accounts/${account}/zerotrust/routes/hostname`],
            ['devices', `/accounts/${account}/gateway/rules`],
          );
        if (warp) reads.push(['devices', `/accounts/${account}/devices/settings`]);
        const read = (key: PermissionKey, path: string, fix: string): Effect.Effect<void, NetworkFailure> =>
          cloud.api.call('GET', path).pipe(
            Effect.asVoid,
            Effect.catchTag('ApiError', (error) =>
              Effect.flatMap(deniedAs(error, undefined), () =>
                Effect.sync(() => {
                  gaps.push(fix.replace('{}', PERMISSIONS[key]));
                }),
              ),
            ),
          );
        for (const [key, path] of reads) yield* read(key, path, 'add "{}" to the token');
        for (const key of yield* missingEdit(cloud.api, account, neededPermissions(cfg))) {
          gaps.push(`add "${PERMISSIONS[key]}" to the token (it can read but not change this)`);
        }
        if (warp)
          yield* read(
            'org',
            `/accounts/${account}/access/organizations`,
            'add "{}" to the token (for the client session setting)',
          );
        return [...new Set(gaps)];
      });

    const verify = (cloudflare: CloudflareApi, account: string): Effect.Effect<boolean, NetworkFailure> =>
      Effect.gen(function* verifying() {
        for (const path of ['/user/tokens/verify', `/accounts/${account}/tokens/verify`]) {
          const got = yield* orNothing(cloudflare.object('GET', path));
          if (got?.['status'] === 'active') return true;
        }
        return false;
      });

    const zoneRecords = (cloudflare: CloudflareApi, zoneName: string): Effect.Effect<unknown, NetworkFailure> =>
      Effect.gen(function* reading() {
        const zones = yield* cloudflare.list('GET', `/zones?name=${zoneName}`);
        if (!zones[0]) return yield* new Failed(`zone ${zoneName} not visible to the token`);
        return yield* cloudflare.call('GET', `/zones/${s(zones[0]['id'])}/dns_records?per_page=1`);
      });

    const probe = (cfg: Cluster, fetcher?: Fetch): Effect.Effect<[PermissionKey, boolean][] | null, NetworkFailure> =>
      Effect.gen(function* probing() {
        const cloudflare = yield* api.open(cfg, fetcher);
        const account = cfg.cloudflare.account_id;
        if (!(yield* verify(cloudflare, account))) return null;
        const checks: [PermissionKey, () => Effect.Effect<unknown, NetworkFailure>][] = [];
        if (cfg.auth.ingress === 'cloudflared') {
          checks.push(['tunnels', () => cloudflare.call('GET', `/accounts/${account}/cfd_tunnel?per_page=1`)]);
          checks.push(['dns', () => zoneRecords(cloudflare, cfg.cloudflare.zone)]);
        }
        if (cfg.auth.mode === 'cloudflare-access') {
          checks.push(['access', () => cloudflare.call('GET', `/accounts/${account}/access/apps`)]);
          checks.push(['idps', () => cloudflare.call('GET', `/accounts/${account}/access/identity_providers`)]);
          if (!cfg.auth.cloudflare.team)
            checks.push(['org', () => cloudflare.call('GET', `/accounts/${account}/access/organizations`)]);
          if (privateNetwork(cfg))
            checks.push(['routes', () => cloudflare.call('GET', `/accounts/${account}/zerotrust/routes/hostname`)]);
          if (privateNetwork(cfg) || cfg.auth.cloudflare.require_warp) {
            checks.push(['devices', () => cloudflare.call('GET', `/accounts/${account}/devices/settings`)]);
          }
        }
        const out: [PermissionKey, boolean][] = [];
        for (const [name, check] of checks) {
          out.push([
            name,
            yield* check().pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            ),
          ]);
        }
        return out;
      });

    return { ownGroups, missingEdit, preflight, verify, probe };
  }

  static layer: Layer.Layer<NetworkPermissionsService, never, NetworkApiService> = Layer.effect(
    NetworkPermissionsService,
    Effect.gen(function* made() {
      return NetworkPermissionsService.of(NetworkPermissionsService.make(yield* NetworkApiService));
    }),
  );
}
