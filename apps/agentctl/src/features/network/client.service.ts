// What the Cloudflare One client needs from the account: its authentication session, the Gateway proxy, and the sign-in
// hosts in the device profiles' Include lists (so an expired client can re-authenticate).
import { Context, Effect, Layer } from 'effect';
import { privateNetwork, type Cluster } from '@/core/config.ts';
import { Util, type Failed, type Json, type UtilApi } from '@/core/util.ts';
import { NetworkApiService, type NetworkApi } from './api.service.ts';
import type { Cloud, CloudflareApi } from './utils/cloud.ts';
import { pyRepr, s } from './utils/json.ts';
import { deniedAs } from './utils/denied.ts';
import { FRONTEND_ENTRY, idpStatePath } from './utils/names.ts';
import { ORG_READ_ONLY } from './utils/permissions.ts';
import {
  frontendGaps as frontendNeeds,
  idpHosts,
  needsReauth,
  ownEntry,
  reauthGaps,
  recordedIdps,
  REAUTH,
  routedThrough,
  type FrontendGap,
  type Profile,
  type ReauthGap,
} from './utils/reauth.ts';
import type { NetworkFailure } from './utils/types.ts';

export interface NetworkClient {
  // the IdP hosts setup put in each Include list, by the list's API path
  readonly addedIdps: (cfg: Cluster) => Effect.Effect<Record<string, string[]>>;
  // every Include-mode device profile and what re-authentication needs in it
  readonly gaps: (
    cfg: Cluster,
    api: CloudflareApi,
    account: string,
    org: Json,
    readdIdp?: boolean,
  ) => Effect.Effect<ReauthGap[], NetworkFailure>;
  // every device profile and what the T3 desktop's frontend on the edge's address needs in it (WARP route only)
  readonly frontendGaps: (
    cfg: Cluster,
    api: CloudflareApi,
    account: string,
  ) => Effect.Effect<FrontendGap[], NetworkFailure>;
  // make the Include-mode profiles route the edge's address through the client, and take agentlab's own entry out when
  // the frontend is not on that route any more
  readonly frontendEntries: (cloud: Cloud) => Effect.Effect<void, NetworkFailure>;
  // turn on the account settings clients need, only when off or unset (never shorten the session or disable the proxy)
  readonly prerequisites: (cloud: Cloud) => Effect.Effect<void, NetworkFailure>;
}

export class NetworkClientService extends Context.Service<NetworkClientService, NetworkClient>()(
  'agentlab/network/NetworkClientService',
) {
  static make(util: UtilApi, api: NetworkApi): NetworkClient {
    const addedIdps = (cfg: Cluster): Effect.Effect<Record<string, string[]>> =>
      Effect.map(util.loadJson(idpStatePath(cfg)), recordedIdps);

    // every device profile: its name for people, its Include list's path and the profile itself
    const profilesOf = (cloudflare: CloudflareApi, account: string): Effect.Effect<Profile[], NetworkFailure> =>
      Effect.gen(function* reading() {
        const base = `/accounts/${account}/devices/policy`;
        const profiles: Profile[] = [['default', `${base}/include`, yield* cloudflare.object('GET', base)]];
        for (const p of yield* cloudflare.list('GET', `/accounts/${account}/devices/policies`)) {
          if (!p['default'])
            profiles.push([pyRepr(p['name'] || p['policy_id']), `${base}/${s(p['policy_id'])}/include`, p]);
        }
        return profiles;
      });

    const gaps = (
      cfg: Cluster,
      cloudflare: CloudflareApi,
      account: string,
      org: Json,
      readdIdp = false,
    ): Effect.Effect<ReauthGap[], NetworkFailure> =>
      Effect.gen(function* gapping() {
        if (!needsReauth(cfg)) return [];
        const providers = yield* cloudflare.list('GET', `/accounts/${account}/access/identity_providers`);
        const idp = yield* Effect.try({ try: () => idpHosts(cfg, providers), catch: (error) => error as Failed });
        const recorded = yield* addedIdps(cfg);
        return reauthGaps(cfg, org, idp, yield* profilesOf(cloudflare, account), recorded, readdIdp);
      });

    const frontendGaps = (
      cfg: Cluster,
      cloudflare: CloudflareApi,
      account: string,
    ): Effect.Effect<FrontendGap[], NetworkFailure> =>
      Effect.gen(function* gapping() {
        return frontendNeeds(cfg, yield* profilesOf(cloudflare, account));
      });

    // Include-mode profiles route the T3 desktop's two addresses through the client while it is on WARP, and lose
    // agentlab's own entries when it is not; Exclude-mode profiles are never edited (doctor says what to change).
    const frontendEntries = (cloud: Cloud): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* entering() {
        // a token that never needed the device profiles is not asked for them
        const found = yield* frontendGaps(cloud.cfg, cloud.api, cloud.account).pipe(
          Effect.catchTag('ApiError', (error) => deniedAs(error, [] as FrontendGap[])),
        );
        for (const gap of found) {
          if (gap.add.length) {
            yield* api.write(
              cloud,
              `add ${gap.add.join(', ')} to the Include list of the ${gap.profile} device profile (the T3 desktop reaches its frontend and the hub on them)`,
              'PUT',
              gap.path,
              [...gap.have, ...gap.add.map((address) => ({ address, description: FRONTEND_ENTRY }))],
            );
          }
          if (gap.drop.length) {
            yield* api.write(
              cloud,
              `remove ${gap.drop.join(', ')} from the Include list of the ${gap.profile} device profile (agentlab added ${gap.drop.length > 1 ? 'them' : 'it'} for the T3 desktop)`,
              'PUT',
              gap.path,
              gap.have.filter((e) => !(ownEntry(e) && gap.drop.includes(s(e['address'])))),
            );
          }
        }
      });

    // Include-mode profiles get the team domain (and the IdP hosts with tunnel_idp); IdP hosts agentlab added while
    // tunnel_idp is off go, and ones a person removed stay removed unless --readd-idp.
    const reauthHosts = (cloud: Cloud, org: Json): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* reauthing() {
        const found = yield* gaps(cloud.cfg, cloud.api, cloud.account, org, cloud.readdIdp);
        for (const gap of found) {
          if (!gap.missing.length && !gap.drop.length) continue;
          const what: string[] = [];
          const idps = gap.missing.filter((h) => gap.idps.includes(h));
          const team = gap.missing.filter((h) => !idps.includes(h));
          if (team.length) what.push(`add ${team.join(', ')} to the Include list of the ${gap.profile} device profile`);
          for (const h of idps) {
            what.push(
              `add ${h} to the Include list of the ${gap.profile} device profile ([auth.cloudflare] tunnel_idp: ` +
                `${routedThrough(h)} on enrolled devices goes through WARP)`,
            );
          }
          for (const h of gap.drop) {
            what.push(
              `remove ${h} from the Include list of the ${gap.profile} device profile (agentlab added it; it routed ` +
                `${routedThrough(h)} through WARP)`,
            );
          }
          const kept = gap.have.filter((e) => !(e['description'] === REAUTH && gap.drop.includes(s(e['host']))));
          const added = gap.missing.map((h) => ({ host: h, description: REAUTH }));
          yield* api.write(cloud, what.join('; '), 'PUT', gap.path, [...kept, ...added]);
        }
        for (const gap of found) {
          for (const h of gap.removed) {
            yield* util.warn(
              `${h} was removed from the Include list of the ${gap.profile} device profile after agentlab added it, so ` +
                'it stays out (run agentctl cloudflare setup --readd-idp to add it back)',
            );
          }
        }
        const tunneled = [...new Set(found.flatMap((g) => g.idps.filter((h) => !g.removed.includes(h))))];
        if (tunneled.length) {
          yield* util.say(
            `  Split tunnel: ${tunneled.map((h) => `${routedThrough(h)} (${h})`).join(', ')} on enrolled devices goes ` +
              'through WARP ([auth.cloudflare] tunnel_idp)',
          );
        }
        if (cloud.plan.dry) return;
        const record = Object.fromEntries(found.filter((g) => g.idps.length).map((g) => [g.path, g.idps]));
        const path = idpStatePath(cloud.cfg);
        if (Object.keys(record).length || (yield* util.exists(path)))
          yield* util.writeIfChanged(path, `${JSON.stringify(record, null, 2)}\n`);
      });

    const prerequisites = (cloud: Cloud): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* preparing() {
        const priv = privateNetwork(cloud.cfg);
        if (!needsReauth(cloud.cfg)) return;
        const path = `/accounts/${cloud.account}/access/organizations`;
        const org = yield* cloud.api.object('GET', path);
        if (!org['warp_auth_session_duration']) {
          const duration = cloud.cfg.cloudflare.client_session || '24h';
          const body = Object.fromEntries(Object.entries(org).filter(([k]) => !ORG_READ_ONLY.includes(k)));
          body['warp_auth_session_duration'] = duration;
          yield* api.write(
            cloud,
            `set the Cloudflare One Client authentication session duration to ${duration} (it had none)`,
            'PUT',
            path,
            body,
          );
        }
        yield* reauthHosts(cloud, org);
        if (priv) {
          const devices = `/accounts/${cloud.account}/devices/settings`;
          const settings = yield* cloud.api.object('GET', devices);
          const off = ['gateway_proxy_enabled', 'gateway_udp_proxy_enabled'].filter((k) => !settings[k]);
          if (off.length) {
            const names = off.map((k) => (k === 'gateway_proxy_enabled' ? 'TCP' : 'UDP')).join(' and ');
            yield* api.write(
              cloud,
              `turn on the Gateway proxy for ${names} (it was off)`,
              'PATCH',
              devices,
              Object.fromEntries(off.map((k) => [k, true])),
            );
          }
        }
      });

    return { addedIdps, gaps, frontendGaps, frontendEntries, prerequisites };
  }

  static layer: Layer.Layer<NetworkClientService, never, Util | NetworkApiService> = Layer.effect(
    NetworkClientService,
    Effect.gen(function* made() {
      return NetworkClientService.of(NetworkClientService.make(yield* Util, yield* NetworkApiService));
    }),
  );
}
