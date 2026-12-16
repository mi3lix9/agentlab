// The checks of how people reach the agents: Cloudflare (the tunnel, the token, Access), Tailscale, tinyauth, the edge.
import { Effect, Layer, Context } from 'effect';
import { constants } from 'node:fs';
import * as config from '@/core/config.ts';
import type { Cluster } from '@/core/config.ts';
import { errorText, str, Util, type UtilApi } from '@/core/util.ts';
import {
  cloudflare,
  NetworkApiService,
  NetworkChecksService,
  NetworkPermissionsService,
  NetworkSetupService,
  type NetworkApi,
  type NetworkChecks,
  type NetworkPermissions,
  type NetworkSetup,
} from '@/features/network/index.ts';
import { render, StacksDeployService, StacksPinsService } from '@/features/stacks/index.ts';
import type { Checks } from '@/features/stacks/index.ts';
import { DoctorProbeService, type DoctorProbe } from './probe.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { WINDOWS_NETBIRD, WINDOWS_TAILSCALE } from './utils/constants.ts';
import { personLinks, statusOf } from './utils/netbird.ts';
import { hostnameOf, oneLabelBelow, parseObject, tinyauthFixed, tunnelQuic } from './utils/network.ts';

type Deploy = typeof StacksDeployService.Service;
type Pins = typeof StacksPinsService.Service;

export interface DoctorNetwork {
  // how people sign in and reach the edge: auth mode, the tunnel, Cloudflare, Tailscale, tinyauth, public ports
  readonly access: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
  // the tunnel's token and process, its protocol and the names' levels
  readonly cloudflared: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
  // the last 10 minutes of cloudflared's log: the core stack's container, or the host unit for public names
  readonly tunnelLog: (cfg: Cluster) => Effect.Effect<string, Fails>;
  // a tunnel that keeps failing to dial QUIC and never registers since: outbound UDP 7844 is blocked
  readonly tunnelProtocol: (cfg: Cluster, c: Checks, log: string) => Effect.Effect<void>;
  // phones on the client reach only routed private names: bark_public must be one
  readonly bark: (cfg: Cluster, c: Checks) => Effect.Effect<void>;
  // the Cloudflare API token is valid and reaches what agentlab needs
  readonly cloudflareToken: (cfg: Cluster, c: Checks) => Effect.Effect<void>;
  // each public name is one label below the zone
  readonly domainLevels: (cfg: Cluster, c: Checks) => Effect.Effect<void>;
}

export class DoctorNetworkService extends Context.Service<DoctorNetworkService, DoctorNetwork>()(
  'agentlab/doctor/DoctorNetworkService',
) {
  static make(
    util: UtilApi,
    probe: DoctorProbe,
    deploy: Deploy,
    pins: Pins,
    api: NetworkApi,
    permissions: NetworkPermissions,
    setup: NetworkSetup,
    checks: NetworkChecks,
  ): DoctorNetwork {
    // What a call to Cloudflare answers; when it fails, the check `id` records why and the answer is undefined.
    const asked = <A, E>(c: Checks, id: string, call: Effect.Effect<A, E>): Effect.Effect<A | undefined> =>
      call.pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            c.add(id, false, `Cloudflare API: ${errorText(error)}`, 'agentctl secret set cloudflare-api (a new token)');
            return undefined;
          }),
        ),
      );

    const domainLevels = (cfg: Cluster, c: Checks): Effect.Effect<void> =>
      Effect.sync(() => {
        const zone = cfg.cloudflare.zone;
        if (!zone) return;
        for (const name of render.publicHosts(cfg)) {
          c.add(
            `level-${name}`,
            oneLabelBelow(name, zone),
            `${name} is one label below ${zone}`,
            `Cloudflare's free certificate covers only <name>.${zone}: use a name like agents.${zone}`,
            'warning',
          );
        }
      });

    const tunnelLog = (cfg: Cluster): Effect.Effect<string, Fails> =>
      Effect.gen(function* logging() {
        if (!config.privateNetwork(cfg)) {
          const [, log] = yield* util.run(['journalctl', '-u', 'cloudflared', '--since', '-10min', '-o', 'cat'], {
            check: false,
          });
          return log;
        }
        const [id] = yield* deploy.containers(cfg, 'agentlab-core', 'cloudflared');
        if (!id) return '';
        return (yield* util.run(['docker', 'logs', '--since', '10m', id], { check: false }))[1];
      });

    const tunnelProtocol = (cfg: Cluster, c: Checks, log: string): Effect.Effect<void> =>
      Effect.sync(() => {
        const fact = tunnelQuic(cfg.cloudflare.protocol, log);
        if (fact) c.add(...fact);
      });

    const cloudflared = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* tunneling() {
        const token = `${cfg.data}/secrets/cloudflare-tunnel.token`;
        const present = yield* probe.privateFile(token);
        if (present === null) c.sudo('tunnel-token', `tunnel token in ${token}`);
        else c.add('tunnel-token', present, `tunnel token in ${token}`, 'agentctl cloudflare setup');
        if (!config.privateNetwork(cfg)) {
          c.add(
            'cloudflared',
            (yield* util.which('cloudflared')) !== null && (yield* probe.active('cloudflared')),
            'cloudflared running',
            'agentctl install (after agentctl cloudflare setup wrote the token)',
          );
        }
        yield* tunnelProtocol(cfg, c, yield* tunnelLog(cfg));
        yield* domainLevels(cfg, c);
      });

    const bark = (cfg: Cluster, c: Checks): Effect.Effect<void> =>
      Effect.sync(() => {
        const pub = cfg.bark.public;
        const routed = render.privateNames(cfg).includes(hostnameOf(pub));
        c.add(
          'bark-private',
          routed,
          routed
            ? `phones link Bark at ${pub}, a private name over the tunnel`
            : `[hub] bark_public ${pub} is not a private name routed over the tunnel: phones cannot link Bark`,
          `remove [hub] bark_public (the default is https://${cfg.bark.hostname}, or http:// without https), ` +
            'then agentctl apply',
          'warning',
        );
      });

    const cloudflareToken = (cfg: Cluster, c: Checks): Effect.Effect<void> =>
      Effect.gen(function* tokening() {
        const probes = yield* asked(c, 'cloudflare-token', permissions.probe(cfg));
        if (probes === undefined) return;
        if (probes === null) {
          c.add(
            'cloudflare-token',
            false,
            'Cloudflare API token is valid',
            'the token was refused (expired, revoked or mistyped): create a new one in My Profile → API Tokens, ' +
              'then agentctl secret set cloudflare-api',
          );
          return;
        }
        c.add('cloudflare-token', true, 'Cloudflare API token is valid');
        for (const [name, ok] of probes) {
          c.add(
            `cloudflare-token-${name}`,
            ok,
            ok ? `token reaches ${name}` : `token lacks ${cloudflare.PERMISSIONS[name]}`,
            `edit the token (My Profile → API Tokens) and add: ${cloudflare.PERMISSIONS[name]}`,
          );
        }
      });

    const cloudflareAccess = (cfg: Cluster, c: Checks): Effect.Effect<void> =>
      Effect.gen(function* accessing() {
        c.add(
          'audience',
          Boolean(cfg.auth.cloudflare.team && cfg.auth.cloudflare.audience),
          'Cloudflare Access application known (team and audience)',
          'agentctl cloudflare setup (finds the team and creates the application); until then the gate refuses everyone',
        );
        const tokenFile = cfg.cloudflare.api_token_file;
        if (
          !(yield* util.isRoot) &&
          tokenFile &&
          !(yield* probe.can(tokenFile, constants.R_OK)) &&
          (yield* probe.privateFile(tokenFile)) !== false
        ) {
          c.sudo('cloudflare-api', 'the Access login methods (the API token is root-only)');
          return;
        }
        if (!(yield* api.configured(cfg))) {
          c.add(
            'cloudflare-api',
            false,
            'Cloudflare API token saved',
            'create a token (My Profile → API Tokens) and save it: agentctl secret set cloudflare-api',
            'warning',
          );
          return;
        }
        const idps = yield* asked(c, 'cloudflare-api', setup.identityProviders(cfg));
        if (idps === undefined) return;
        const names = idps.map((i) => str(i['name']));
        const wanted = cfg.cloudflare.login_method;
        if (wanted) {
          c.add(
            'login-method',
            names.some((n) => n.trim().toLowerCase() === wanted.trim().toLowerCase()),
            `login method '${wanted}' exists in Cloudflare Zero Trust`,
            `set [auth.cloudflare] login_method to one of: ${names.join(', ') || '(none yet: add one in Zero Trust)'}`,
          );
          return;
        }
        const offered = names.join(', ');
        c.add(
          'login-methods',
          true,
          `Zero Trust login methods offered: ${offered || 'none listed (the one-time PIN by email still works)'}` +
            (offered ? '; [auth.cloudflare] login_method can pin people to one' : ''),
        );
      });

    const clientOnly = (cfg: Cluster, c: Checks): Effect.Effect<void> =>
      Effect.gen(function* limiting() {
        if (!(yield* api.configured(cfg))) return;
        if (!(yield* util.isRoot) && !(yield* probe.can(cfg.cloudflare.api_token_file, constants.R_OK))) return;
        const facts = yield* asked(c, 'client-only', checks.clientOnly(cfg));
        if (facts === undefined) return;
        for (const [id, ok, message, fix, severity] of facts)
          c.add(id, ok, message, fix, severity === 'info' ? 'warning' : severity);
      });

    const tailscale = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* tailing() {
        const cli = yield* probe.tailscaleCli;
        const [rc, out]: [number, string] = cli
          ? yield* util.run([cli, 'status', '--json'], { check: false })
          : [1, ''];
        const status = rc === 0 ? parseObject(out) : {};
        const state = typeof status['BackendState'] === 'string' ? status['BackendState'] : '';
        c.add(
          'tailscale',
          state === 'Running',
          `Tailscale ${state || 'not running'}${cli === WINDOWS_TAILSCALE ? ' (Windows)' : ''}`,
          'install Tailscale and run: sudo tailscale up (on WSL: Tailscale for Windows, signed in)',
        );
        const extra = render.tailnetServes(cfg);
        const portsOnly = config.portsOnly(cfg);
        if (portsOnly && extra.length === 0) {
          c.add(
            'tailscale-ports',
            true,
            'everything is on published ports over your tailnet: tailscale serve and tailnet HTTPS are not used',
          );
          c.add(
            'tailscale-acl',
            false,
            "who may reach the published ports is decided by your tailnet ACL and this host's firewall",
            'manual: allow only your own devices to reach this node on the published ports',
            'warning',
          );
          return;
        }
        if (state === 'Running') {
          const certs = status['CertDomains'];
          c.add(
            'tailscale-https',
            Array.isArray(certs) && certs.length > 0,
            'tailnet HTTPS certificates (tailscale serve needs them)',
            'manual: Tailscale admin console → DNS → enable MagicDNS and HTTPS Certificates',
          );
        }
        const serve = cli ? (yield* util.run([cli, 'serve', 'status', '--json'], { check: false }))[1] : '';
        const edge = portsOnly ? [] : [`127.0.0.1:${render.INGRESS_PORT}`, `127.0.0.1:${render.HUB_INGRESS_PORT}`];
        const want = [...edge, ...extra.map((x) => x.target.replace(/^http:\/\//, ''))];
        c.add(
          'tailscale-serve',
          want.every((w) => serve.includes(w)),
          portsOnly
            ? 'tailscale serve gives the hub and the T3 frontend tailnet HTTPS'
            : `tailscale serve maps 443, the hub port${extra.length ? ' and the T3 frontend' : ''} to the edge`,
          'agentctl install (step tailscale)',
        );
        const ports = [...(portsOnly ? [] : [443, cfg.auth.hub_port]), ...extra.map((x) => x.https)];
        c.add(
          'tailscale-acl',
          false,
          'who may reach this machine is decided by your tailnet ACL',
          'manual: in the Tailscale admin console, allow exactly the agent owners and admins to reach this node on ' +
            (ports.length === 2 ? ports.join(' and ') : ports.join(', ')),
          'warning',
        );
      });

    // NetBird: the daemon and this machine's peer, the API token the gate reads peers and users with, who each person
    // is in NetBird, and whether an access policy exposes this machine wider than the hub is meant for
    const netbird = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* netbirding() {
        const nb = cfg.auth.netbird;
        const cli = yield* probe.netbirdCli;
        const [rc, out]: [number, string] = cli
          ? yield* util.run([cli, 'status', '--json'], { check: false })
          : [1, ''];
        const status = statusOf(rc === 0 ? out : '');
        c.add(
          'netbird-daemon',
          status.up,
          `NetBird daemon ${status.up ? `running ${status.version}` : 'not running'}${cli === WINDOWS_NETBIRD ? ' (Windows)' : ''}`,
          'install NetBird and run: sudo netbird up (on WSL: NetBird for Windows, signed in)',
        );
        c.add(
          'netbird-peer',
          status.connected,
          `this machine is a connected NetBird peer${status.fqdn ? ` (${status.fqdn})` : ''}`,
          'sudo netbird up, or agentctl install (step netbird)',
        );
        const portsOnly = config.portsOnly(cfg);
        if (status.up && !portsOnly) {
          c.add(
            'netbird-address',
            status.address === nb.address,
            `[auth.netbird] address ${nb.address || '(empty)'} is this machine's NetBird address`,
            `set [auth.netbird] address = "${status.address}", then agentctl apply`,
          );
          c.add(
            'netbird-name',
            status.fqdn === cfg.domain,
            `[cluster] domain ${cfg.domain} is this machine's NetBird name`,
            `set [cluster] domain = "${status.fqdn}": it is the name the other peers resolve`,
            'warning',
          );
          c.add(
            'netbird-edge',
            yield* probe.listening(nb.port, nb.address),
            `the edge answers on ${nb.address}:${nb.port} (plain http over the tunnel)`,
            'agentctl apply; then agentctl status',
          );
        }
        if (portsOnly) {
          c.add(
            'netbird-acl',
            false,
            "who may reach the published ports is decided by your NetBird access policy and this host's firewall",
            'manual: allow only your own devices to reach this peer on the published ports',
            'warning',
          );
        }
        const file = `${cfg.data}/secrets/netbird-token`;
        if (!(yield* util.isRoot) && !(yield* probe.can(file, constants.R_OK))) {
          c.sudo('netbird-token', `the NetBird API token in ${file} and what it can reach`);
          return;
        }
        const token = ((yield* probe.read(file)) ?? '').trim();
        c.add(
          'netbird-token-saved',
          token !== '',
          'a NetBird API token is saved',
          'create a service user with the Auditor role in NetBird (Team → Service Users), make a token for it, then agentctl secret set netbird-token; the token is never written to cluster.toml',
        );
        if (!token) return;
        const gateCopy = ((yield* probe.read(`${cfg.data}/${render.GATE_SECRETS_DIR}/netbird-token`)) ?? '').trim();
        c.add('netbird-token-gate', gateCopy === token, 'the gate has the same token', 'agentctl apply');
        const directory = yield* probe
          .netbirdDirectory(nb.management_url, token)
          .pipe(Effect.match({ onFailure: (why) => ({ why }), onSuccess: (d) => ({ d }) }));
        if ('why' in directory) {
          c.add(
            'netbird-api',
            false,
            `NetBird API at ${nb.management_url}: ${directory.why}`,
            'check [auth.netbird] management_url, and that the token is valid (agentctl secret set netbird-token)',
          );
          return;
        }
        const dir = directory.d;
        c.add(
          'netbird-api',
          true,
          `NetBird API token works (${dir.users.size} users, ${new Set(dir.peers.values()).size} peers)`,
        );
        const mine = dir.peers.get(status.address);
        const people = render.people(cfg);
        for (const link of personLinks(dir, people, nb.users)) {
          c.add(
            `netbird-user-${link.email}`,
            link.problem === '',
            `${link.email}: ${link.problem || 'linked to a NetBird user'}`,
            link.fix,
            'warning',
          );
        }
        const named = new Set([...dir.peers.values()].flatMap((p) => p.groups));
        for (const [key, group] of [
          ['users_group', nb.users_group],
          ['admins_group', nb.admins_group],
        ] as const) {
          if (group) {
            c.add(
              `netbird-${key}`,
              named.has(group),
              `[auth.netbird] ${key} "${group}" has peers`,
              `add peers to a NetBird group named "${group}" (or fix the name)`,
              'warning',
            );
          }
        }
        if (!mine) return;
        const exposed = yield* probe
          .netbirdExposure(nb.management_url, token, mine.groups)
          .pipe(Effect.match({ onFailure: (why) => ({ why }), onSuccess: (list) => ({ list }) }));
        if ('why' in exposed) {
          c.add(
            'netbird-policy',
            false,
            `could not read the access policies: ${exposed.why}`,
            'the token needs read access to policies (the Auditor role)',
            'warning',
          );
        } else if (exposed.list.length === 0) {
          c.add('netbird-policy', true, 'no NetBird policy exposes this machine to every peer or on every port');
        } else {
          for (const [i, p] of exposed.list.entries()) {
            c.add(
              `netbird-policy-${i}`,
              false,
              `NetBird policy "${p.policy}" lets ${p.from.join(', ')} reach this machine on ${p.ports}`,
              `in NetBird → Access Control, allow only your agentlab users group to this machine's group on TCP ${[nb.port, cfg.auth.hub_port].join(', ')} and disable the default All policy`,
              'warning',
            );
          }
        }
      });

    const tinyauth = (cfg: Cluster, c: Checks): Effect.Effect<void> =>
      Effect.gen(function* authing() {
        const t = cfg.tinyauth;
        for (const key of ['google_client_id_file', 'google_client_secret_file'] as const) {
          const words = key.replaceAll('_', ' ');
          if ((yield* probe.privateFile(t[key])) === null) {
            c.sudo(`tinyauth-${key}`, `tinyauth ${words}: ${t[key]}`);
            continue;
          }
          c.add(
            `tinyauth-${key}`,
            yield* util.isFile(t[key]),
            `tinyauth ${words}: ${t[key]}`,
            `create a Google OAuth client (redirect https://${t.domain}/api/oauth/callback/google), then agentctl ` +
              'secret set tinyauth-google-id and agentctl secret set tinyauth-google-secret',
          );
        }
        const image = t.image || (yield* pins.image(cfg, 'tinyauth'));
        c.add(
          'tinyauth-version',
          tinyauthFixed(image),
          `tinyauth image ${image}`,
          `use ${config.TINYAUTH_IMAGE} or newer (fixes CVE-2026-77560 and GHSA-r27r-rr9v-vv37)`,
          'warning',
        );
        const ok = yield* probe.fetchOk(`http://127.0.0.1:${render.INGRESS_PORT}/`, { Host: t.domain });
        c.add('tinyauth', ok, `tinyauth answers on ${t.domain}`, 'agentctl apply; then agentctl status');
      });

    const access = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* reaching() {
        const { mode, ingress } = cfg.auth;
        if (mode === 'none' && !config.portsOnly(cfg)) {
          c.add(
            'auth',
            false,
            'auth.mode = "none": only this machine can reach the agents, and everyone is admin',
            'for real use set [auth] mode to cloudflare-access, tailscale, netbird or tinyauth',
            'warning',
          );
        }
        if (ingress === 'cloudflared') yield* cloudflared(cfg, c);
        const tokenFile = cfg.cloudflare.api_token_file;
        const usesCloudflare = ingress === 'cloudflared' || mode === 'cloudflare-access';
        if (usesCloudflare && tokenFile && !(yield* probe.can(tokenFile, constants.R_OK))) {
          if (!(yield* util.isRoot) && (yield* probe.privateFile(tokenFile)) !== false) {
            c.sudo('cloudflare-token', `the Cloudflare API token in ${tokenFile} and what it can reach`);
          }
        } else if (usesCloudflare && (yield* api.configured(cfg))) {
          yield* cloudflareToken(cfg, c);
        }
        if (mode === 'cloudflare-access') {
          yield* cloudflareAccess(cfg, c);
          if (config.privateNetwork(cfg) || cfg.auth.cloudflare.require_warp) yield* clientOnly(cfg, c);
          if (config.privateNetwork(cfg) && cfg.bark.port) yield* bark(cfg, c);
        }
        if (mode === 'tailscale') yield* tailscale(cfg, c);
        if (mode === 'netbird') yield* netbird(cfg, c);
        if (mode === 'tinyauth') yield* tinyauth(cfg, c);
        if (ingress === 'public') {
          for (const port of [80, 443]) {
            c.add(
              `public-${port}`,
              yield* probe.listening(port),
              `edge listening on :${port}`,
              `agentctl apply; then open port ${port} in the server's and the network's firewall`,
            );
          }
        }
        const published = [...cfg.agents.flatMap((a) => Object.values(a.publish)), cfg.hub.publish].filter(Boolean);
        if (published.length) {
          c.add(
            'published',
            false,
            `ports published on ${cfg.publish_address}: ${published.join(', ')} (they skip the edge and the gate)`,
            'fine for a one-person setup behind your own firewall; remove [agents.publish] / [hub] publish otherwise',
            'warning',
          );
        }
      });

    return { access, cloudflared, tunnelLog, tunnelProtocol, bark, cloudflareToken, domainLevels };
  }

  static layer: Layer.Layer<
    DoctorNetworkService,
    never,
    | Util
    | DoctorProbeService
    | StacksDeployService
    | StacksPinsService
    | NetworkApiService
    | NetworkPermissionsService
    | NetworkSetupService
    | NetworkChecksService
  > = Layer.effect(
    DoctorNetworkService,
    Effect.gen(function* made() {
      return DoctorNetworkService.of(
        DoctorNetworkService.make(
          yield* Util,
          yield* DoctorProbeService,
          yield* StacksDeployService,
          yield* StacksPinsService,
          yield* NetworkApiService,
          yield* NetworkPermissionsService,
          yield* NetworkSetupService,
          yield* NetworkChecksService,
        ),
      );
    }),
  );
}
