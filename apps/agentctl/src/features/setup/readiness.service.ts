// What the machine must be able to do before setup installs on it, found out first and, where a step can, fixed in the
// same run: names resolve on the host and inside a container, port 443 is open (and 80, which only host apt needs), the
// auth backend answers at the address as written, daemon.json can be merged into, Sysbox and fuse3 are what Docker runs
// with. `check` runs before setup changes anything and stops on what no step can fix, all of it at once; `settle` runs
// before the first install step that needs a container and fixes Docker's DNS itself; doctor shows `inspect`.
import { Context, Effect, Layer } from 'effect';
import { lookup } from 'node:dns/promises';
import type { Cluster } from '@/core/config.ts';
import { Needs } from '@/core/errors.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { DAEMON_JSON, daemonSettings, daemonWithDns } from '@/core/utils/daemon.ts';
import { StacksPinsService, type StacksPins } from '@/features/stacks/index.ts';
import { SetupPreflightService, type SetupPreflight } from './preflight.service.ts';
import {
  CLOUDFLARE_API,
  daemonFindings,
  DOCKER_REPO,
  EGRESS,
  finding,
  netbirdFinding,
  NETWORK,
  parseProbe,
  pickDns,
  PROBE_HOST,
  PROBE_SCRIPT,
  PUBLIC_RESOLVERS,
  report,
  resolversOf,
  sysboxFinding,
  versionOf,
  type Finding,
  type HttpResult,
  type Probe,
  type ReadinessHost,
} from './utils/readiness.ts';

export interface SetupReadiness {
  // every check this machine can answer now (the ones that need Docker only when it runs), each with its fix; the test
  // container's image is pulled only with `pull` (doctor changes nothing)
  inspect(cfg: Cluster, pull?: boolean): Effect.Effect<Finding[], Fails>;
  // before setup changes anything: the host's own problems and these, every one that no step can fix, stopped on at once
  // (Needs); what a step or the run fixes by itself is said as a line
  check(cfg: Cluster): Effect.Effect<void, Fails>;
  // once Docker is there, before the first step that runs a container: starts a stopped Docker and sets Docker's DNS when
  // containers cannot resolve names, each as one line, then stops on what is left
  settle(cfg: Cluster): Effect.Effect<void, Fails>;
}

type Docker = { kind: 'absent' | 'denied' | 'down' } | { kind: 'up'; version: string };

const DOCKER_WAIT_POLLS = 30;
const DOCKER_POLL_S = 2;

export class SetupReadinessService extends Context.Service<SetupReadinessService, SetupReadiness>()(
  'agentlab/setup/SetupReadinessService',
) {
  static make(
    util: UtilApi,
    preflight: SetupPreflight,
    pins: StacksPins,
    host: ReadinessHost = SetupReadinessService.host(util),
  ): SetupReadiness {
    // a command whose timeout is an answer too
    const soft = (cmd: string[], timeout: number): Effect.Effect<[number, string]> =>
      util
        .run(cmd, { check: false, timeout })
        .pipe(Effect.catch(() => Effect.succeed([124, 'timed out'] as [number, string])));

    const dockerState = (): Effect.Effect<Docker> =>
      Effect.gen(function* asking() {
        if (!(yield* util.which('docker'))) return { kind: 'absent' };
        const [rc, out] = yield* soft(['docker', 'version', '--format', '{{.Server.Version}}'], 30);
        if (rc === 0) return { kind: 'up', version: out.trim() };
        return { kind: out.toLowerCase().includes('permission denied') ? 'denied' : 'down' };
      });

    // polled until `docker info` answers: a Docker just started or restarted takes a few seconds
    const waitForDocker = (): Effect.Effect<boolean> =>
      Effect.gen(function* waiting() {
        for (let round = 0; round < DOCKER_WAIT_POLLS; round++) {
          if ((yield* soft(['docker', 'info'], 30))[0] === 0) return true;
          yield* util.sleep(DOCKER_POLL_S);
        }
        return false;
      });

    const tail = (out: string): string => out.trim().split('\n').at(-1) || 'no output';

    // one throwaway container on a throwaway user-defined bridge (what the stacks' networks are, with Docker's own resolver
    // in the middle) runs the probe; `resolvers` are the ones it should try one by one
    // The image is pulled only when `pull` (doctor changes nothing: with the image not there it says it did not check).
    const probeIn = (
      cfg: Cluster,
      resolvers: readonly string[],
      pull: boolean,
    ): Effect.Effect<{ probe: Probe | null; why: string; kind: 'pull' | 'skipped' | 'run' }, Fails> =>
      Effect.gen(function* probing() {
        const image = yield* pins.image(cfg, 'valkey');
        if ((yield* soft(['docker', 'image', 'inspect', image], 30))[0] !== 0) {
          if (!pull) return { probe: null, why: `not checked: ${image} is not pulled yet`, kind: 'skipped' };
          const [rc, out] = yield* soft(['docker', 'pull', '-q', image], 600);
          if (rc) return { probe: null, why: `Docker could not pull ${image} (${tail(out)})`, kind: 'pull' };
        }
        const [made, said] = yield* soft(['docker', 'network', 'create', NETWORK], 30);
        if (made && !said.includes('already exists')) {
          return { probe: null, why: `Docker could not make a test network (${tail(said)})`, kind: 'run' };
        }
        return yield* Effect.gen(function* running() {
          const [, out] = yield* soft(
            [
              'docker',
              'run',
              '--rm',
              '--network',
              NETWORK,
              '--entrypoint',
              'sh',
              image,
              '-c',
              PROBE_SCRIPT,
              'sh',
              PROBE_HOST,
              ...resolvers,
            ],
            120,
          );
          const probe = parseProbe(out);
          return {
            probe,
            why: probe ? '' : `a test container did not run (${tail(out)})`,
            kind: 'run' as const,
          };
        }).pipe(Effect.ensuring(Effect.asVoid(soft(['docker', 'network', 'rm', NETWORK], 30))));
      });

    // the container's view of names and the two ports
    const containers = (
      cfg: Cluster,
      daemon: Record<string, unknown> | null,
      pull: boolean,
    ): Effect.Effect<Finding[], Fails> =>
      Effect.gen(function* containing() {
        const { probe, why, kind } = yield* probeIn(cfg, [], pull);
        if (!probe) {
          return [
            finding(
              kind === 'run' ? 'container-run' : 'container-image',
              false,
              why,
              kind === 'run'
                ? 'check that Docker runs containers: docker run --rm hello-world'
                : "check this host's DNS and outbound HTTPS (443) to registry-1.docker.io, then: docker pull the image again",
              kind === 'skipped' ? 'warning' : 'error',
            ),
          ];
        }
        const fixable = daemon !== null && !('dns' in daemon);
        const own =
          daemon !== null && 'dns' in daemon
            ? ` (daemon.json's dns ${JSON.stringify(daemon['dns'])} does not answer)`
            : '';
        const out = [
          finding(
            'container-dns',
            probe.dns,
            probe.dns
              ? 'containers resolve names'
              : `containers cannot resolve names (${PROBE_HOST} did not resolve inside one: the host's resolver may be one containers cannot reach, such as NetBird's)${own}`,
            fixable
              ? `setup sets "dns" in ${DAEMON_JSON} to resolvers containers can reach and restarts Docker`
              : `set "dns" in ${DAEMON_JSON} to a resolver containers can reach (or allow them DNS, UDP and TCP 53), restart Docker`,
            'error',
            fixable ? 'dns' : null,
          ),
        ];
        if (probe.dns) {
          out.push(
            finding(
              'container-https',
              probe.https,
              `containers reach ${PROBE_HOST} on port 443`,
              `allow outbound HTTPS (443) from containers in the firewall in front of this host: image builds fetch packages and downloads over it`,
            ),
            finding(
              'container-http',
              probe.http,
              probe.http
                ? `containers reach ${PROBE_HOST} on port 80`
                : "containers cannot reach port 80: agentlab's builds use https, but apt sources on this host that use http:// need it",
              'allow outbound HTTP (80), or point apt at https mirrors',
              'warning',
            ),
          );
        }
        return out;
      });

    const hostFindings = (cfg: Cluster, docker: Docker): Effect.Effect<Finding[]> =>
      Effect.gen(function* hosting() {
        const out: Finding[] = [];
        const targets: (readonly [string, string])[] = [...EGRESS];
        if (docker.kind === 'absent') targets.push(DOCKER_REPO);
        if (cfg.auth.mode === 'cloudflare-access' || cfg.auth.ingress === 'cloudflared') targets.push(CLOUDFLARE_API);
        const probe = EGRESS[0]?.[0] ?? '';
        const resolves = yield* host.lookup(probe);
        out.push(
          finding(
            'host-dns',
            resolves,
            resolves ? 'this host resolves names' : `this host cannot resolve names (${probe} did not resolve)`,
            "fix this host's resolver (/etc/resolv.conf, systemd-resolved) so that it resolves public names",
          ),
        );
        if (!resolves) return out;
        const got = yield* Effect.forEach(
          targets,
          ([name]) => host.get(`https://${name}/`).pipe(Effect.map((r): [string, HttpResult] => [name, r])),
          { concurrency: 'unbounded' },
        );
        for (const [name, result] of got) {
          const [, why] = targets.find(([n]) => n === name) ?? [name, ''];
          out.push(
            finding(
              `egress-${name}`,
              'status' in result,
              'status' in result
                ? `this host reaches ${name} on port 443`
                : `this host cannot reach ${name} on port 443 (${why}): ${result.error}`,
              `allow outbound HTTPS (443) to ${name} in the firewall in front of this host`,
            ),
          );
        }
        if (cfg.auth.mode === 'netbird') {
          const url = cfg.auth.netbird.management_url;
          out.push(netbirdFinding(url, yield* host.get(`${url}/api/peers`)));
        }
        return out;
      });

    const sysboxFindings = (docker: Docker): Effect.Effect<Finding[]> =>
      Effect.gen(function* boxing() {
        const [rc, out] = yield* soft(['dpkg-query', '-W', '-f', '${db:Status-Status} ${Version}', 'sysbox-ce'], 30);
        if (rc || !out.startsWith('installed ')) return []; // not installed: the install step installs the pin
        const have = versionOf(out).join('.');
        // fusermount3 is what Sysbox 0.7 (the pinned one, which the install step puts in place) needs, and its package does
        // not pull it in
        return [
          sysboxFinding(have, docker.kind === 'up' ? docker.version : ''),
          finding(
            'sysbox-fuse3',
            yield* host.which('fusermount3'),
            'fusermount3 is installed',
            'Sysbox 0.7+ needs fusermount3 and its package does not pull it in: apt-get install -y fuse3 (agentctl install --only sysbox does)',
            'error',
            'install',
          ),
        ];
      });

    const inspect = (cfg: Cluster, pull = false): Effect.Effect<Finding[], Fails> =>
      Effect.gen(function* inspecting() {
        const docker = yield* dockerState();
        const out = yield* hostFindings(cfg, docker);
        const text = yield* util.readText(DAEMON_JSON);
        const settings = daemonSettings(text);
        out.push(...daemonFindings(settings, text !== undefined, cfg.isolation));
        if (cfg.isolation === 'sysbox') out.push(...(yield* sysboxFindings(docker)));
        if (docker.kind === 'down') {
          out.push(
            finding(
              'docker-running',
              false,
              'Docker is installed but not running',
              'setup starts it (systemctl enable --now docker)',
              'error',
              'docker-start',
            ),
          );
        }
        if (docker.kind === 'up') {
          out.push(
            finding('docker-version', true, `Docker ${docker.version}`),
            ...(yield* containers(cfg, settings, pull)),
          );
        }
        return out;
      });

    const startDocker = (): Effect.Effect<void, Fails> =>
      Effect.gen(function* starting() {
        yield* util.run(['systemctl', 'enable', '--now', 'docker']);
        if (yield* waitForDocker()) yield* util.say('  Docker was not running: started it');
      });

    // Docker's dns: the host's resolvers containers reach, else a public one, merged into daemon.json, then Docker restarts
    // and answers again. false when no resolver answers inside a container (nothing to set).
    const fixDns = (cfg: Cluster): Effect.Effect<boolean, Fails> =>
      Effect.gen(function* fixing() {
        const hostResolvers = resolversOf(yield* host.resolverFiles);
        const { probe } = yield* probeIn(cfg, [...hostResolvers, ...PUBLIC_RESOLVERS], true);
        const picked = probe ? pickDns(probe.resolvers, hostResolvers) : null;
        const next = picked ? daemonWithDns(yield* util.readText(DAEMON_JSON), picked.dns) : null;
        if (!picked || next === null) return false;
        yield* util.editKeeping(DAEMON_JSON, next);
        const [, ids] = yield* soft(['docker', 'ps', '-q'], 30);
        const running = ids.split('\n').filter(Boolean).length;
        yield* util.run(['systemctl', 'restart', 'docker']);
        yield* waitForDocker();
        yield* util.say(
          `  containers couldn't resolve names: set Docker's dns to ${picked.dns.join(', ')} (${picked.source}) in ${DAEMON_JSON} and restarted Docker${running ? `; its ${running} running containers restarted with it` : ''}`,
        );
        return true;
      });

    const preflightFindings = (cfg: Cluster): Effect.Effect<Finding[], Fails> =>
      Effect.map(preflight.problems(cfg, true), (problems) =>
        problems.map(([id, message, fix]) => finding(id, false, message, fix)),
      );

    // What a person does when the run's own remedy did not work (a remedy that is an install step is the step's to try).
    const MANUAL: Record<string, string> = {
      'container-dns': `set "dns" in ${DAEMON_JSON} to a resolver containers can reach (setup tried this host's resolvers and ${PUBLIC_RESOLVERS.join(', ')}: none answered inside a container), or allow containers DNS (UDP and TCP 53)`,
      'docker-running': 'systemctl status docker; journalctl -u docker',
    };

    // the errors the run can do nothing about: those with no remedy, and (once tried) those whose remedy was the run's
    const stuck = (found: readonly Finding[], tried: boolean): Finding[] =>
      found
        .filter((f) => !f.ok && f.level === 'error' && (f.remedy === null || (tried && f.remedy !== 'install')))
        .map((f) => (f.remedy === null ? f : { ...f, remedy: null, fix: MANUAL[f.id] ?? f.fix }));

    return {
      inspect,
      check: (cfg) =>
        Effect.gen(function* checking() {
          const own = yield* preflightFindings(cfg);
          const found = yield* inspect(cfg, true);
          const blocked = [...own, ...stuck(found, false)];
          for (const f of found) if (!f.ok && f.remedy) yield* util.say(`  will fix: ${f.message} (${f.fix})`);
          if (blocked.length) return yield* new Needs(report(blocked));
        }),
      settle: (cfg) =>
        Effect.gen(function* settling() {
          let found = yield* inspect(cfg, true);
          if (found.some((f) => f.remedy === 'docker-start')) {
            yield* startDocker();
            found = yield* inspect(cfg, true);
          }
          if (found.some((f) => f.id === 'container-dns' && f.remedy === 'dns') && (yield* fixDns(cfg))) {
            found = yield* inspect(cfg, true);
          }
          const blocked = stuck(found, true);
          if (blocked.length) return yield* new Needs(report(blocked));
        }),
    };
  }

  // The machine as the checks read it.
  static host(util: UtilApi): ReadinessHost {
    return {
      lookup: (name) =>
        Effect.promise(() =>
          lookup(name).then(
            () => true,
            () => false,
          ),
        ),
      get: (url) =>
        Effect.promise(async (): Promise<HttpResult> => {
          try {
            const got = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
            await got.body?.cancel();
            return { status: got.status };
          } catch (error) {
            return { error: error instanceof Error ? error.message : 'no answer' };
          }
        }),
      resolverFiles: Effect.all([util.readText('/etc/resolv.conf'), util.readText('/run/systemd/resolve/resolv.conf')]),
      which: (program) => Effect.map(util.which(program), (found) => found !== null),
    };
  }

  static layer: Layer.Layer<SetupReadinessService, never, Util | SetupPreflightService | StacksPinsService> =
    Layer.effect(
      SetupReadinessService,
      Effect.gen(function* made() {
        return SetupReadinessService.of(
          SetupReadinessService.make(yield* Util, yield* SetupPreflightService, yield* StacksPinsService),
        );
      }),
    );
}
