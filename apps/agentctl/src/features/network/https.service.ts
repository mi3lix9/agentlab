// Private HTTPS on the Cloudflare side: whether the edge's certificate is trusted, the OIDC sign-in application the gate
// signs people in with, and the marker that has the gate redirect plain HTTP.
import { Context, Effect, Layer } from 'effect';
import { unlinkSync } from 'node:fs';
import { Failed, Util, type Json, type UtilApi } from '@/core/util.ts';
import { NetworkApiService, type NetworkApi } from './api.service.ts';
import { NetworkGateService, type NetworkGate } from './gate.service.ts';
import { NetworkProbeService, type NetworkProbe } from './probe.service.ts';
import { named, type Cloud } from './utils/cloud.ts';
import { covered443, hasPort443, obj, objs, s, same, sortedStrings } from './utils/json.ts';
import { CALLBACK, gateDir, GATE_FILES, LIVE, privateHosts, signedInHosts } from './utils/names.ts';
import type { NetworkFailure } from './utils/types.ts';

export interface NetworkHttps {
  // whether 443 may join the people's app: already joined (never taken back), or every signed-in name has a trusted
  // certificate
  readonly ready: (cloud: Cloud) => Effect.Effect<boolean, NetworkFailure>;
  // the Access for SaaS OIDC app the gate signs in with; its secret is shown only at creation, so a lost one means a new
  // app
  readonly signInApp: (cloud: Cloud, policy: string, idps: string[]) => Effect.Effect<void, NetworkFailure>;
  // https turned off: agentlab's own OIDC application goes (after the people's app is back to port 80)
  readonly dropSignIn: (cloud: Cloud) => Effect.Effect<void, NetworkFailure>;
  // the gate redirects HTTP to HTTPS only while this marker file exists
  readonly markLive: (cloud: Cloud, on: boolean) => Effect.Effect<void, NetworkFailure>;
}

export class NetworkHttpsService extends Context.Service<NetworkHttpsService, NetworkHttps>()(
  'agentlab/network/NetworkHttpsService',
) {
  static make(util: UtilApi, api: NetworkApi, gate: NetworkGate, probe: NetworkProbe): NetworkHttps {
    const ready = (cloud: Cloud): Effect.Effect<boolean, NetworkFailure> =>
      Effect.gen(function* checking() {
        if (hasPort443(yield* api.peopleApp(cloud))) return true;
        for (const h of signedInHosts(cloud.cfg)) if ((yield* probe.edgeCertificate(h))[0] === null) return false;
        return true;
      });

    const signInApp = (cloud: Cloud, policy: string, idps: string[]): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* signingIn() {
        const { cfg, account } = cloud;
        const hosts = signedInHosts(cfg);
        const warp = !(yield* api.accountAllowsClientSignIn(cloud));
        const saas: Json = {
          auth_type: 'oidc',
          redirect_uris: hosts.map((h) => `https://${h}${CALLBACK}`),
          grant_types: ['authorization_code_with_pkce'],
          scopes: ['openid', 'email', 'profile'],
          allow_pkce_without_client_secret: false,
        };
        const body: Json = {
          name: named(cloud, 'sign-in'),
          type: 'saas',
          app_launcher_visible: false,
          policies: [{ id: policy, precedence: 1 }],
          allowed_idps: idps,
          auto_redirect_to_identity: idps.length === 1,
          saas_app: saas,
        };
        if (warp) body['allow_authenticate_via_warp'] = true; // left out otherwise: a PUT replaces the rest
        const apps = yield* api.apps(cloud);
        const withName = apps.filter((a) => a['name'] === body['name']);
        const mine = yield* gate.secret(cfg, 'client_id');
        let found = withName.find((a) => mine && obj(a['saas_app'])['client_id'] === mine);
        if (found && !(yield* gate.secret(cfg, 'client_secret'))) found = undefined;
        if (found) {
          const have = obj(found['saas_app']);
          if (
            !same(sortedStrings(have['redirect_uris']), sortedStrings(saas['redirect_uris'])) ||
            !same(sortedStrings(have['scopes']), sortedStrings(saas['scopes'])) ||
            !same(sortedStrings(have['grant_types']), sortedStrings(saas['grant_types'])) ||
            !same(
              objs(found['policies']).map((p) => p['id']),
              [policy],
            ) ||
            !same(sortedStrings(found['allowed_idps']), [...idps].sort()) ||
            Boolean(found['allow_authenticate_via_warp']) !== warp
          ) {
            body['saas_app'] = { ...saas, client_id: mine }; // a PUT replaces the app: keep its client
            yield* api.write(
              cloud,
              `update Access application ${s(body['name'])} (OIDC sign-in for the gate)`,
              'PUT',
              `/accounts/${account}/access/apps/${s(found['id'])}`,
              body,
            );
          }
        } else {
          const facts = yield* gate.facts(cloud, apps);
          yield* gate.move(cloud, facts, { ...facts, sign_in: true });
          const made = yield* api.write(
            cloud,
            `create Access application ${s(body['name'])} (OIDC sign-in for the gate): ${hosts.join(', ')}`,
            'POST',
            `/accounts/${account}/access/apps`,
            body,
          );
          const client = obj(obj(made)['saas_app']);
          if (made && !(client['client_id'] && client['client_secret'])) {
            return yield* new Failed(
              `Cloudflare made ${s(body['name'])} but returned no client id and secret: run setup again`,
            );
          }
          if (made) {
            yield* gate.save(cfg, 'client_id', s(client['client_id']));
            yield* gate.save(cfg, 'client_secret', s(client['client_secret']));
            yield* cloud.plan.change(`saved its client id and secret to ${gateDir(cfg)} (only the gate reads them)`);
          }
        }
        for (const old of withName.filter((a) => a !== found)) {
          yield* api.write(
            cloud,
            `remove the replaced Access application ${s(old['name'])} (${s(obj(old['saas_app'])['client_id']) || 'None'})`,
            'DELETE',
            `/accounts/${account}/access/apps/${s(old['id'])}`,
          );
        }
      });

    const dropSignIn = (cloud: Cloud): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* dropping() {
        const apps = yield* api.apps(cloud);
        const facts = yield* gate.facts(cloud, apps);
        for (const app of apps.filter((a) => a['name'] === named(cloud, 'sign-in'))) {
          yield* gate.move(cloud, facts, { ...facts, sign_in: false });
          yield* api.write(
            cloud,
            `remove Access application ${s(app['name'])} (https is off)`,
            'DELETE',
            `/accounts/${cloud.account}/access/apps/${s(app['id'])}`,
          );
        }
      });

    const markLive = (cloud: Cloud, on: boolean): Effect.Effect<void, NetworkFailure> =>
      Effect.gen(function* marking() {
        const { cfg } = cloud;
        const path = `${gateDir(cfg)}/${LIVE}`;
        if (!on) {
          // always a legal move: only live and broken have the marker, and both may drop it
          if (yield* util.exists(path))
            yield* cloud.plan.change(
              'stop redirecting plain HTTP to HTTPS',
              null,
              Effect.sync(() => {
                unlinkSync(path);
              }),
            );
          return;
        }
        if (yield* util.exists(path)) return;
        const apps = yield* api.apps(cloud);
        const covered = covered443(apps.find((a) => a['name'] === cloud.name) ?? {});
        let secrets = true;
        for (const k of Object.keys(GATE_FILES)) if (!(yield* gate.secret(cfg, k))) secrets = false;
        if (privateHosts(cfg).every((h) => covered.has(h)) && secrets) {
          const facts = yield* gate.facts(cloud, apps);
          yield* gate.move(cloud, facts, { ...facts, live: true });
          const now = yield* util.now;
          yield* cloud.plan.change(
            'redirect plain HTTP to HTTPS (Access covers port 443)',
            null,
            gate.save(cfg, LIVE, new Date(now * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')),
          );
        }
      });

    return { ready, signInApp, dropSignIn, markLive };
  }

  static layer: Layer.Layer<
    NetworkHttpsService,
    never,
    Util | NetworkApiService | NetworkGateService | NetworkProbeService
  > = Layer.effect(
    NetworkHttpsService,
    Effect.gen(function* made() {
      return NetworkHttpsService.of(
        NetworkHttpsService.make(
          yield* Util,
          yield* NetworkApiService,
          yield* NetworkGateService,
          yield* NetworkProbeService,
        ),
      );
    }),
  );
}
