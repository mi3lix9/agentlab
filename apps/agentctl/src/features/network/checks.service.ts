// The read-only doctor facts about the Cloudflare account: what the client, the private names, private HTTPS and
// enrollment need, each with its fix.
import { Context, Effect, Layer } from 'effect';
import { privateHttps, privateNetwork, type Cluster } from '@/core/config.ts';
import { Plan, type Json } from '@/core/util.ts';
import { render } from '@/features/stacks/index.ts';
import { NetworkApiService, type NetworkApi } from './api.service.ts';
import { NetworkClientService, type NetworkClient } from './client.service.ts';
import { NetworkGateService, type NetworkGate } from './gate.service.ts';
import { NetworkProbeService, type NetworkProbe } from './probe.service.ts';
import { named, type Cloud, type CloudflareApi } from './utils/cloud.ts';
import { covered443, obj, objs, s, same } from './utils/json.ts';
import { CALLBACK, CERT_WARN_DAYS, gateDir, GATE_FILES, privateHosts, signedInHosts } from './utils/names.ts';
import { parseNetwork, netText, within, type Net } from './utils/net.ts';
import { CLIENT_SESSION_FIX, GATEWAY_PROXY_FIX, PERMISSIONS } from './utils/permissions.ts';
import { REAUTH, routedThrough } from './utils/reauth.ts';
import type { Fact, Fetch, NetworkFailure } from './utils/types.ts';

export interface NetworkChecks {
  // read-only doctor facts for network = "private" or require_warp
  readonly clientOnly: (cfg: Cluster, fetcher?: Fetch) => Effect.Effect<Fact[], NetworkFailure>;
  // read-only private HTTPS checks: edge certificate, gate sign-in app and secrets, 443 on the people's app, redirect
  readonly https: (
    cloud: Cloud,
    apps: Json[],
    app: Json | undefined,
    orgSignIn: boolean,
  ) => Effect.Effect<Fact[], NetworkFailure>;
  // read-only warnings about what open client enrollment could expose elsewhere in the account
  readonly enrollmentExposure: (
    cfg: Cluster,
    api: CloudflareApi,
    account: string,
    apps: Json[],
    ours: string,
  ) => Effect.Effect<Fact[]>;
}

export class NetworkChecksService extends Context.Service<NetworkChecksService, NetworkChecks>()(
  'agentlab/network/NetworkChecksService',
) {
  static make(api: NetworkApi, client: NetworkClient, gate: NetworkGate, probe: NetworkProbe): NetworkChecks {
    // what a read answers, or undefined when Cloudflare refused it
    const tryRead = <A>(read: Effect.Effect<A, NetworkFailure>): Effect.Effect<A | undefined> =>
      read.pipe(Effect.catch(() => Effect.succeed(undefined)));

    const enrollmentExposure = (
      cfg: Cluster,
      cloudflare: CloudflareApi,
      account: string,
      apps: Json[],
      ours: string,
    ): Effect.Effect<Fact[]> =>
      Effect.gen(function* exposing() {
        const out: Fact[] = [];
        const domains = new Set(cfg.auth.allow_domains.map((d) => d.toLowerCase()));
        if (domains.size) {
          const policyList = (yield* tryRead(cloudflare.list('GET', `/accounts/${account}/access/policies`))) ?? [];
          const policies = new Map(policyList.map((p) => [p['id'], p]));
          const openApps: string[] = [];
          for (const app of apps) {
            if (s(app['name']).startsWith(ours) || app['type'] === 'warp') continue;
            const appRules = objs(app['policies']).flatMap((ref) => objs((policies.get(ref['id']) ?? ref)['include']));
            const hit = [
              ...new Set(
                appRules
                  .filter((r) => 'email_domain' in r)
                  .map((r) => s(obj(r['email_domain'])['domain']).toLowerCase())
                  .filter((d) => domains.has(d)),
              ),
            ].sort();
            if (hit.length) openApps.push(`${s(app['name'])} admits everyone @${hit.join(', @')}`);
          }
          if (openApps.length) {
            out.push([
              'enrollment-exposure',
              false,
              `${openApps.join('; ')}: anyone who can enroll the Cloudflare One client (your allow_domains) could reach these too`,
              'narrow those applications to the people who need them, or drop allow_domains and list owners; ' +
                'agentlab never changes other applications',
              'warning',
            ]);
          }
        }
        const routes = yield* tryRead(cloudflare.list('GET', `/accounts/${account}/teamnet/routes?is_deleted=false`));
        if (routes === undefined) return out;
        const covered = apps
          .flatMap((a) => objs(a['destinations']))
          .filter((d) => d['type'] === 'private' && d['cidr'])
          .map((d) => parseNetwork(s(d['cidr'])))
          .filter((n): n is Net => n !== null);
        const bare: string[] = [];
        for (const r of routes) {
          const net = parseNetwork(s(r['network']));
          if (!net) continue;
          if (!covered.some((c) => within(net, c)))
            bare.push(`${netText(net)} (${s(r['tunnel_name']) || s(r['tunnel_id']) || 'a tunnel'})`);
        }
        if (bare.length) {
          out.push([
            'uncovered-routes',
            true,
            `private routes with no Access application in front: ${bare.join(', ')} (enrolled client devices reach them ` +
              'unless a Gateway network policy stops them)',
            '',
            'info',
          ]);
        }
        return out;
      });

    const https = (
      cloud: Cloud,
      apps: Json[],
      app: Json | undefined,
      orgSignIn: boolean,
    ): Effect.Effect<Fact[], NetworkFailure> =>
      Effect.gen(function* checking() {
        const { cfg } = cloud;
        const out: Fact[] = [];
        for (const host of signedInHosts(cfg)) {
          const [days, why] = yield* probe.edgeCertificate(host);
          out.push([
            `certificate-${host}`,
            days !== null && days >= CERT_WARN_DAYS,
            `the edge serves a trusted certificate for ${host}${days !== null ? ` (${days} days left)` : `: ${why}`}`,
            "agentctl apply; if it stays, the edge's log names the Let's Encrypt problem (DNS → Edit on the zone " +
              'for the token in acme_token_file)',
            days === null ? 'error' : 'warning',
          ]);
        }
        const name = named(cloud, 'sign-in');
        const mine = yield* gate.secret(cfg, 'client_id');
        const signIn = apps.find((a) => a['name'] === name);
        const saas = obj(signIn?.['saas_app']);
        const want = signedInHosts(cfg)
          .map((h) => `https://${h}${CALLBACK}`)
          .sort();
        const have = (Array.isArray(saas['redirect_uris']) ? (saas['redirect_uris'] as unknown[]).map(s) : []).sort();
        out.push([
          'sign-in-app',
          Boolean(signIn) && saas['client_id'] === mine && same(have, want),
          `the gate signs people in with ${name} (Access for SaaS, OIDC), and holds its client`,
          'agentctl cloudflare setup',
          'error',
        ]);
        out.push([
          'sign-in-client-session',
          Boolean(signIn?.['allow_authenticate_via_warp']) || orgSignIn,
          'the sign-in application accepts the Cloudflare One client session (no login prompt on enrolled devices)',
          'agentctl cloudflare setup sets it; without it people sign in once per session in the browser',
          'info',
        ]);
        let secrets = true;
        for (const k of Object.keys(GATE_FILES)) if (!(yield* gate.secret(cfg, k))) secrets = false;
        out.push([
          'gate-secrets',
          secrets,
          `the gate has its client and session key (${gateDir(cfg)})`,
          'agentctl cloudflare setup (client), agentctl apply (session key)',
          'error',
        ]);
        const covered = covered443(app);
        const missing = privateHosts(cfg).filter((h) => !covered.has(h));
        out.push([
          'https-port',
          !missing.length,
          missing.length
            ? `Access does not cover port 443 for ${missing.join(', ')} yet (plain HTTP works meanwhile)`
            : 'Access covers port 443 for every name',
          'agentctl apply adds it once the certificate is in place',
          'warning',
        ]);
        if (!(yield* gate.live(cfg))) {
          out.push([
            'https-live',
            false,
            'plain HTTP is not redirected to HTTPS yet',
            'agentctl apply, once the two above pass',
            'info',
          ]);
          return out;
        }
        for (const h of signedInHosts(cfg)) {
          const [ok, why] = yield* probe.edgeRedirect(h);
          out.push([
            `https-redirect-${h}`,
            ok,
            ok ? `http://${h} redirects to HTTPS` : `http://${h} does not redirect to HTTPS: ${why}`,
            'agentctl apply; if it persists, open an issue with this line',
            'error',
          ]);
        }
        return out;
      });

    const clientOnly = (cfg: Cluster, fetcher?: Fetch): Effect.Effect<Fact[], NetworkFailure> =>
      Effect.gen(function* checking() {
        const cloudflare = yield* api.open(cfg, fetcher);
        const account = cfg.cloudflare.account_id;
        const cloud = api.session(cfg, cloudflare, new Plan(true));
        const out: Fact[] = [];
        const priv = privateNetwork(cfg);
        const settings = yield* tryRead(cloudflare.object('GET', `/accounts/${account}/devices/settings`));
        if (settings) {
          out.push([
            'gateway-proxy',
            Boolean(settings['gateway_proxy_enabled']),
            'Gateway proxy is on (the client sends web traffic through Gateway)',
            GATEWAY_PROXY_FIX,
            priv ? 'error' : 'warning',
          ]);
        } else {
          out.push([
            'gateway-proxy',
            true,
            "couldn't read the client settings with this token: check the Gateway proxy is on (Zero Trust → " +
              'Traffic policies → Traffic settings)',
            '',
            'info',
          ]);
        }
        let orgSignIn = false;
        const org = (yield* tryRead(cloudflare.object('GET', `/accounts/${account}/access/organizations`))) ?? null;
        if (org) {
          orgSignIn = Boolean(org['allow_authenticate_via_warp']);
          out.push([
            'client-session',
            Boolean(org['warp_auth_session_duration']),
            'a Cloudflare One Client authentication session duration is set (client sessions can sign in)',
            CLIENT_SESSION_FIX,
            'error',
          ]);
        } else {
          out.push(['client-session', true, `couldn't read it: ${CLIENT_SESSION_FIX}`, '', 'info']);
        }
        const gaps = yield* tryRead(client.gaps(cfg, cloudflare, account, org ?? {}));
        if (gaps) {
          const short = gaps.filter((g) => g.missing.length);
          out.push([
            'client-reauth',
            !short.length,
            short.length
              ? short
                  .map((g) => `the ${g.profile} device profile is in Include mode without ${g.missing.join(', ')}`)
                  .join('; ') + ': an expired client asks to be connected and cannot be'
              : 'an expired client session can re-authenticate (Include-mode profiles list the team domain' +
                (cfg.cloudflare.tunnel_idp ? ' and the sign-in provider, as tunnel_idp asks)' : ')'),
            'agentctl cloudflare setup',
            'error',
          ]);
          const signIn = gaps.filter((g) => g.signIn.length);
          if (signIn.length) {
            out.push([
              'split-tunnel-sign-in',
              false,
              signIn
                .map((g) => `the ${g.profile} device profile's Include list has ${g.signIn.join(', ')}`)
                .join('; ') +
                `: ${[...new Set(signIn.flatMap((g) => g.signIn))].map(routedThrough).join(', ')} on enrolled devices ` +
                'goes through WARP, and a Gateway rule that blocks someone breaks that sign-in in every app they use',
              `if agentlab added it (description "${REAUTH}"): agentctl cloudflare setup; otherwise remove it in Zero ` +
                'Trust → Team & Resources → Devices → Device profiles → Split Tunnels',
              'warning',
            ]);
          }
          const removed = gaps.filter((g) => g.removed.length);
          if (removed.length) {
            out.push([
              'client-reauth-idp',
              false,
              removed
                .map((g) => `${g.removed.join(', ')} was removed from the ${g.profile} device profile`)
                .join('; ') + ' after agentlab added it for tunnel_idp; setup leaves it out',
              'agentctl cloudflare setup --readd-idp to add it back, or set [auth.cloudflare] tunnel_idp = false',
              'warning',
            ]);
          }
        } else {
          out.push(['client-reauth', true, "couldn't read the device profiles with this token", '', 'info']);
        }
        const apps = yield* cloudflare.list('GET', `/accounts/${account}/access/apps`);
        const app = apps.find((a) => a['name'] === cloud.name);
        out.push([
          'client-sign-in',
          Boolean(app?.['allow_authenticate_via_warp']) || orgSignIn,
          'devices on the client are signed in with their client session (no browser login; the T3 apps work)',
          'agentctl cloudflare setup; also check Zero Trust → Settings → WARP Client → Device enrollment: ' +
            '"WARP authentication identity" on',
          'error',
        ]);
        if (priv) {
          const hosts = render.privateNames(cfg);
          const kinds = new Set(objs(app?.['destinations']).map((d) => d['type']));
          out.push([
            'private-app',
            kinds.size === 1 && kinds.has('private'),
            'the Access application covers the private hostnames only',
            'agentctl cloudflare setup',
            'error',
          ]);
          const routes = yield* tryRead(cloudflare.list('GET', `/accounts/${account}/zerotrust/routes/hostname`));
          if (routes === undefined) {
            out.push([
              'hostname-routes',
              false,
              'tunnel hostname routes readable',
              `add "${PERMISSIONS.routes}"`,
              'error',
            ]);
          } else {
            const missing = hosts.filter((h) => !routes.some((r) => r['hostname'] === h));
            out.push([
              'hostname-routes',
              !missing.length,
              missing.length ? `no hostname route for ${missing.join(', ')}` : 'every name is routed over the tunnel',
              'agentctl cloudflare setup',
              'error',
            ]);
          }
          const publicNames: string[] = [];
          const zone = cfg.cloudflare.zone;
          const zones = zone ? yield* cloudflare.list('GET', `/zones?name=${zone}`) : [];
          const zoneId = zones[0] ? s(zones[0]['id']) : '';
          for (const host of zoneId ? hosts : []) {
            const found = yield* cloudflare.call('GET', `/zones/${zoneId}/dns_records?name=${host}`);
            if (Array.isArray(found) ? found.length : found) publicNames.push(host);
          }
          out.push([
            'no-public-dns',
            !publicNames.length,
            publicNames.length
              ? `public DNS records exist for ${publicNames.join(', ')} (the names resolve outside the client)`
              : 'no public DNS records for the private names',
            "agentctl cloudflare setup removes agentlab's own; remove any others in DNS → Records",
            'warning',
          ]);
          const warpApp = apps.find((a) => a['type'] === 'warp');
          const policies = yield* cloudflare.list('GET', `/accounts/${account}/access/policies`);
          const ours = policies.find((p) => p['name'] === cloud.name)?.['id'];
          const enrolled = Boolean(warpApp && ours && objs(warpApp['policies']).some((p) => p['id'] === ours));
          out.push([
            'client-enrollment',
            enrolled,
            "agentlab's people may enroll the Cloudflare One client",
            'agentctl cloudflare setup (adds its policy to device enrollment, keeping the others)',
            'error',
          ]);
          out.push(...(yield* enrollmentExposure(cfg, cloudflare, account, apps, cloud.name)));
        }
        if (privateHttps(cfg)) out.push(...(yield* https(cloud, apps, app, orgSignIn)));
        if (cfg.auth.cloudflare.require_warp) {
          const policies = yield* cloudflare.list('GET', `/accounts/${account}/access/policies`);
          const ppl = policies.find((p) => p['name'] === cloud.name) ?? {};
          const posture = objs(ppl['require']).some((r) => 'device_posture' in r);
          out.push([
            'require-client',
            posture,
            'the sign-in policy requires the Cloudflare One client (Gateway device check)',
            'agentctl cloudflare setup',
            'error',
          ]);
        }
        return out;
      });

    return { clientOnly, https, enrollmentExposure };
  }

  static layer: Layer.Layer<
    NetworkChecksService,
    never,
    NetworkApiService | NetworkClientService | NetworkGateService | NetworkProbeService
  > = Layer.effect(
    NetworkChecksService,
    Effect.gen(function* made() {
      return NetworkChecksService.of(
        NetworkChecksService.make(
          yield* NetworkApiService,
          yield* NetworkClientService,
          yield* NetworkGateService,
          yield* NetworkProbeService,
        ),
      );
    }),
  );
}
