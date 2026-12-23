// Cloudflare Access: the people's policy and application (and the T3 apps' Bypass application of a public setup), the
// Gateway device check it may require, and the account's device enrollment.
import { Context, Effect, Layer } from 'effect';
import { privateHttps, privateNetwork } from '@/core/config.ts';
import { isObject, Needs, type Failed, type Json } from '@/core/util.ts';
import { NetworkApiService, type NetworkApi } from './api.service.ts';
import { NetworkGateService, type NetworkGate } from './gate.service.ts';
import { NetworkHttpsService, type NetworkHttps } from './https.service.ts';
import { named, type Cloud } from './utils/cloud.ts';
import { deniedNeeds } from './utils/denied.ts';
import { destinations, destinationText, hasPort443, obj, objs, rules, s, same } from './utils/json.ts';
import { frontendCidrs, FRONTEND_PORT, people, pairHosts, signedInHosts } from './utils/names.ts';
import { APP_READ_ONLY, PERMISSIONS } from './utils/permissions.ts';
import { loginMethods } from './utils/reauth.ts';
import type { NetworkFailure } from './utils/types.ts';

// What the people's Access application is now: its audience, and whether it covers port 443.
export interface People {
  aud: string;
  port_443: boolean;
}

export interface NetworkAccess {
  // the policy `name` (agentlab's own, by name): made when missing, updated when it differs; its id
  readonly policy: (
    cloud: Cloud,
    name: string,
    decision: 'allow' | 'bypass',
    include: Json[],
    describe: string,
    require?: Json[],
  ) => Effect.Effect<string, NetworkFailure>;
  // the policy letting in the people (owners, admins, allowed domains), on the client when that is required
  readonly peoplePolicy: (cloud: Cloud) => Effect.Effect<string, NetworkFailure>;
  // the people's Access application (public: plus the pair hosts' Bypass app); 443 joins once the edge's certificate is
  // trusted, or `ready` when the caller already asked
  readonly access: (cloud: Cloud, signIn?: boolean, ready?: boolean) => Effect.Effect<People, NetworkFailure>;
  // the identity provider ids people may use, as the account lists them
  readonly loginMethods: (cloud: Cloud, providers: Json[]) => Effect.Effect<string[], Failed>;
  // a Bypass app left from a public setup would be a way around the client
  readonly dropAppsBypass: (cloud: Cloud) => Effect.Effect<void, NetworkFailure>;
  // append agentlab's policy to the account's device enrollment app, after the existing ones (kept in order)
  readonly enrollment: (cloud: Cloud, policy: string) => Effect.Effect<void, NetworkFailure>;
}

export class NetworkAccessService extends Context.Service<NetworkAccessService, NetworkAccess>()(
  'agentlab/network/NetworkAccessService',
) {
  static make(api: NetworkApi, gate: NetworkGate, https: NetworkHttps): NetworkAccess {
    const policy = (
      cloud: Cloud,
      name: string,
      decision: 'allow' | 'bypass',
      include: Json[],
      describe: string,
      require: Json[] = [],
    ): Effect.Effect<string, NetworkFailure> =>
      Effect.gen(function* policing() {
        const body = { name: named(cloud, name), decision, include, require };
        const policies = yield* cloud.api.list('GET', `/accounts/${cloud.account}/access/policies`);
        const found = policies.find((p) => p['name'] === body.name);
        if (!found) {
          const made = yield* api.write(
            cloud,
            `create Access policy ${describe}`,
            'POST',
            `/accounts/${cloud.account}/access/policies`,
            body,
          );
          return isObject(made) ? s(made['id']) : `<new ${name} policy id>`;
        }
        if (found['decision'] !== decision || !same(rules(found), rules(body))) {
          yield* api.write(
            cloud,
            `update Access policy ${describe}`,
            'PUT',
            `/accounts/${cloud.account}/access/policies/${s(found['id'])}`,
            body,
          );
        }
        return s(found['id']);
      });

    // The account's Gateway device posture check that Access policies require by id; created when missing.
    const gatewayCheck = (cloud: Cloud): Effect.Effect<string, NetworkFailure> =>
      Effect.gen(function* checking() {
        const checks = yield* cloud.api
          .list('GET', `/accounts/${cloud.account}/devices/posture`)
          .pipe(
            Effect.catchTag('ApiError', (error) =>
              deniedNeeds(error, `the token may not read device posture checks: add "${PERMISSIONS.devices}"`),
            ),
          );
        const found = checks.find((c) => c['type'] === 'gateway');
        if (found) return s(found['id']);
        const made = yield* api.write(
          cloud,
          'create the Gateway device posture check',
          'POST',
          `/accounts/${cloud.account}/devices/posture`,
          {
            name: 'Gateway',
            type: 'gateway',
            description: `made by ${cloud.name}`,
          },
        );
        return isObject(made) && made['id'] ? s(made['id']) : '<new gateway check id>';
      });

    const peoplePolicy = (cloud: Cloud): Effect.Effect<string, NetworkFailure> =>
      Effect.gen(function* policing() {
        const include: Json[] = people(cloud.cfg).map((e) => ({ email: { email: e } }));
        const domains: Json[] = cloud.cfg.auth.allow_domains.map((d) => ({ email_domain: { domain: d } }));
        let describe = `to ${include.length} people${domains.length ? ` and ${domains.length} email domains` : ''}`;
        let require: Json[] = [];
        if (cloud.cfg.auth.cloudflare.require_warp) {
          require = [{ device_posture: { integration_uid: yield* gatewayCheck(cloud) } }];
          describe += ' on the Cloudflare One client';
        }
        return yield* policy(cloud, '', 'allow', [...include, ...domains], describe, require);
      });

    const app = (
      cloud: Cloud,
      name: string,
      hosts: string[],
      policyId: string,
      idps: string[],
      priv = false,
      dests?: Json[],
    ): Effect.Effect<string, NetworkFailure> =>
      Effect.gen(function* applying() {
        const destinationsWanted =
          dests ??
          (priv
            ? hosts.map((h) => ({ type: 'private', hostname: h, port_range: '80' }))
            : hosts.map((h) => ({ type: 'public', uri: h })));
        // Client sign-in per app, unless the account already enables it for all apps (then the flag is refused, #21).
        const warp = (priv || cloud.cfg.auth.cloudflare.require_warp) && !(yield* api.accountAllowsClientSignIn(cloud));
        const body: Json = {
          name: named(cloud, name),
          type: 'self_hosted',
          destinations: destinationsWanted,
          session_duration: '24h',
          app_launcher_visible: false,
          policies: [{ id: policyId, precedence: 1 }],
          // Empty offers every login method and clears an earlier pin.
          allowed_idps: idps,
          auto_redirect_to_identity: idps.length === 1,
        };
        if (warp) body['allow_authenticate_via_warp'] = true; // left out otherwise: a PUT replaces the rest
        if (!priv) body['domain'] = hosts[0]; // private apps have no public destination to name as `domain`
        const apps = yield* api.apps(cloud);
        const found = apps.find((a) => a['name'] === body['name']);
        if (!name) {
          // the people's app: whether it covers 443 is a step of the HTTPS rollout
          const facts = yield* gate.facts(cloud, apps);
          yield* gate.move(cloud, facts, { ...facts, port_443: hasPort443(body) });
        }
        if (!found) {
          const addresses = objs(body['destinations'])
            .filter((d) => d['cidr'])
            .map((d) => `add destination ${s(d['cidr'])} port ${s(d['port_range'])}`);
          const made = yield* api.write(
            cloud,
            `create Access application ${name}: ${hosts.join(', ')}${addresses.length ? ` (${addresses.join('; ')})` : ''}`,
            'POST',
            `/accounts/${cloud.account}/access/apps`,
            body,
          );
          return s(obj(made)['aud']);
        }
        const havePolicies = objs(found['policies']).map((p) => p['id']);
        const haveIdps = (
          Array.isArray(found['allowed_idps']) ? (found['allowed_idps'] as unknown[]).map(s) : []
        ).sort();
        if (
          !same(destinations(found), destinations(body)) ||
          !same(havePolicies, [policyId]) ||
          !same(haveIdps, [...idps].sort()) ||
          Boolean(found['allow_authenticate_via_warp']) !== warp
        ) {
          const [had, now] = [destinations(found), destinations(body)];
          const moved = [
            ...now.filter((d) => !had.includes(d)).map((d) => `add destination ${destinationText(d)}`),
            ...had.filter((d) => !now.includes(d)).map((d) => `remove destination ${destinationText(d)}`),
          ];
          yield* api.write(
            cloud,
            `update Access application ${name}: ${hosts.join(', ')}${moved.length ? ` (${moved.join('; ')})` : ''}`,
            'PUT',
            `/accounts/${cloud.account}/access/apps/${s(found['id'])}`,
            body,
          );
        }
        return s(found['aud']);
      });

    const methods = (cloud: Cloud, providers: Json[]): Effect.Effect<string[], Failed> =>
      Effect.try({ try: () => loginMethods(cloud.cfg, providers), catch: (error) => error as Failed });

    const access = (cloud: Cloud, signIn = false, ready?: boolean): Effect.Effect<People, NetworkFailure> =>
      Effect.gen(function* accessing() {
        const { cfg } = cloud;
        const providers = yield* cloud.api.list('GET', `/accounts/${cloud.account}/access/identity_providers`);
        const idps = yield* methods(cloud, providers);
        const priv = privateNetwork(cfg);
        const policyId = yield* peoplePolicy(cloud);
        if (signIn) yield* https.signInApp(cloud, policyId, idps);
        let dests: Json[] | undefined;
        let ports = ['80'];
        if (priv) {
          if (privateHttps(cfg) && (ready ?? (yield* https.ready(cloud)))) ports = ['80', '443'];
          dests = signedInHosts(cfg).flatMap((h) =>
            ports.map((p) => ({ type: 'private', hostname: h, port_range: p })),
          );
          if (ports.includes('443')) {
            dests.push(...pairHosts(cfg).map((h) => ({ type: 'private', hostname: h, port_range: '443' })));
          }
          // the T3 desktop's frontend and hub, given to it as IPs: plain http on port 80, where Access adds its token
          for (const cidr of frontendCidrs(cfg)) {
            dests.push({ type: 'private', cidr, port_range: String(FRONTEND_PORT) });
          }
        }
        const aud = yield* app(cloud, '', signedInHosts(cfg), policyId, idps, priv, dests);
        if (pairHosts(cfg).length && !priv) {
          const bypass = yield* policy(cloud, 'apps', 'bypass', [{ everyone: {} }], 'for the T3 apps (bypass)');
          yield* app(cloud, 'apps', pairHosts(cfg), bypass, []);
        }
        return { aud, port_443: ports.includes('443') };
      });

    const dropAppsBypass = (cloud: Cloud): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* dropping() {
        for (const found of (yield* api.apps(cloud)).filter((a) => a['name'] === named(cloud, 'apps'))) {
          yield* api.write(
            cloud,
            `remove Access application ${s(found['name'])} (bypass)`,
            'DELETE',
            `/accounts/${cloud.account}/access/apps/${s(found['id'])}`,
          );
        }
        const policies = yield* cloud.api.list('GET', `/accounts/${cloud.account}/access/policies`);
        for (const p of policies.filter((x) => x['name'] === named(cloud, 'apps'))) {
          yield* api.write(
            cloud,
            `remove Access policy ${s(p['name'])}`,
            'DELETE',
            `/accounts/${cloud.account}/access/policies/${s(p['id'])}`,
          );
        }
      });

    const enrollment = (cloud: Cloud, policyId: string): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* enrolling() {
        const warp = (yield* api.apps(cloud)).find((a) => a['type'] === 'warp');
        if (!warp) {
          return yield* new Needs(
            'this account has no device enrollment settings yet: open Zero Trust → Team & Resources → Devices ' +
              'once (it creates them), then run agentctl setup again',
          );
        }
        const have = objs(warp['policies']);
        if (have.some((p) => p['id'] === policyId)) return;
        const top = Math.max(
          0,
          ...have.map((p, i) => (typeof p['precedence'] === 'number' && p['precedence'] ? p['precedence'] : i + 1)),
        );
        const body = Object.fromEntries(Object.entries(warp).filter(([k]) => !APP_READ_ONLY.includes(k)));
        body['policies'] = [...have, { id: policyId, precedence: top + 1 }];
        yield* api.write(
          cloud,
          `let ${named(cloud, '')} enroll the Cloudflare One client (added after the ${have.length} existing enrollment policies)`,
          'PUT',
          `/accounts/${cloud.account}/access/apps/${s(warp['id'])}`,
          body,
        );
      });

    return { policy, peoplePolicy, access, loginMethods: methods, dropAppsBypass, enrollment };
  }

  static layer: Layer.Layer<NetworkAccessService, never, NetworkApiService | NetworkGateService | NetworkHttpsService> =
    Layer.effect(
      NetworkAccessService,
      Effect.gen(function* made() {
        return NetworkAccessService.of(
          NetworkAccessService.make(yield* NetworkApiService, yield* NetworkGateService, yield* NetworkHttpsService),
        );
      }),
    );
}
