// A fake machine for the readiness checks and the install steps: Docker, Sysbox, daemon.json, containers and the network
// as the report of a bad first install had them. `machine()` holds what the host is; `its.util` and `its.host` answer
// from it, so the code under test runs its commands for real and the machine changes as a real one would (restarting
// Docker with a `dns` in daemon.json makes containers resolve). Nothing here runs a host program.
import { Effect } from 'effect';
import type { UtilApi } from '#agentctl/src/core/util.ts';
import { DAEMON_JSON, daemonSettings } from '#agentctl/src/core/utils/daemon.ts';
import { PROBE_HOST, type HttpResult, type ReadinessHost } from '#agentctl/src/features/setup/utils/readiness.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';

export interface Machine {
  docker: 'absent' | 'up' | 'down';
  dockerVersion: string;
  sysbox: string; // the installed Sysbox's version, '' when not installed
  fuse3: boolean;
  daemon: string | undefined; // /etc/docker/daemon.json's text
  resolvers: string[]; // what the host's resolver files name (the first is the one Docker's containers inherit)
  reachable: string[]; // the resolvers that answer inside a container
  containersResolve: boolean; // whether a container's names resolve with Docker's settings as they are
  https: boolean; // containers reach port 443
  http: boolean; // containers reach port 80
  hostResolves: boolean;
  image: boolean; // the test container's image is pulled
  running: number; // containers running now
  // what the host's GET of a url gets (any url not named: 200)
  answers: Record<string, HttpResult>;
}

export interface Its {
  machine: Machine;
  calls: string[][]; // every command the code ran, in order
  gets: string[]; // every url the host fetched
  util: UtilApi;
  host: ReadinessHost;
}

// What a first install of a Debian VM behind a self-hosted NetBird looked like: Docker 29 with Sysbox 0.6.7, no fuse3,
// containers whose resolver is NetBird's (they resolve nothing until Docker gets a dns of its own), a few keys in
// daemon.json that are not agentlab's.
export const reported = (): Machine => ({
  docker: 'up',
  dockerVersion: '29.1.0',
  sysbox: '0.6.7',
  fuse3: false,
  daemon: JSON.stringify({ 'log-driver': 'json-file', runtimes: { 'sysbox-runc': { path: '/usr/bin/sysbox-runc' } } }),
  resolvers: ['100.64.0.2', '203.0.113.7'],
  reachable: ['1.1.1.1', '8.8.8.8', '203.0.113.7'],
  containersResolve: false,
  https: true,
  http: true,
  hostResolves: true,
  image: true,
  running: 0,
  answers: {},
});

// A machine with nothing wrong.
export const healthy = (): Machine => ({
  ...reported(),
  sysbox: '0.7.1',
  fuse3: true,
  containersResolve: true,
  resolvers: ['203.0.113.7'],
});

// `extra` answers the commands this fake does not know (a test's own steps); `overrides` replaces parts of the Util.
export function machine(
  m: Machine,
  extra: (cmd: string[]) => [number, string] | undefined = () => undefined,
  overrides: Partial<UtilApi> = {},
): Its {
  const base = utilWith();
  const calls: string[][] = [];
  const gets: string[] = [];
  const dockerUp = (): boolean => m.docker === 'up';

  const answer = (cmd: string[]): [number, string] | undefined => {
    const [program, a, b] = cmd;
    if (program === 'docker') {
      if (a === 'version') {
        return dockerUp()
          ? [0, m.dockerVersion]
          : [1, 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock'];
      }
      if (a === 'info') return [dockerUp() ? 0 : 1, ''];
      if (a === 'image' && b === 'inspect') return [m.image ? 0 : 1, ''];
      if (a === 'pull') {
        m.image = true;
        return [0, ''];
      }
      if (a === 'network') return [0, 'net'];
      if (a === 'ps') return [0, Array.from({ length: m.running }, (_, i) => `c${i}`).join('\n')];
      if (a === 'run') {
        const tried = cmd.slice(cmd.indexOf(PROBE_HOST) + 1);
        return [
          0,
          [
            `dns=${m.containersResolve ? 'ok' : 'fail'}`,
            `https=${m.https && m.containersResolve ? 'ok' : 'fail'}`,
            `http=${m.http && m.containersResolve ? 'ok' : 'fail'}`,
            ...tried.filter((r) => m.reachable.includes(r)).map((r) => `resolver=${r}`),
          ].join('\n'),
        ];
      }
    }
    if (program === 'systemctl' && (a === 'restart' || a === 'enable') && cmd.includes('docker')) {
      m.docker = 'up';
      // Docker applies its daemon.json when it starts: a dns of its own is what containers resolve through
      const dns = daemonSettings(m.daemon)?.['dns'];
      if (Array.isArray(dns)) m.containersResolve = dns.some((r) => typeof r === 'string' && m.reachable.includes(r));
      return [0, ''];
    }
    if (program === 'dpkg-query') return m.sysbox ? [0, `installed ${m.sysbox}-0.linux`] : [1, ''];
    return extra(cmd);
  };

  const util = utilWith({
    run: fakeRun((cmd) => {
      calls.push(cmd);
      return answer(cmd);
    }),
    which: (program) => {
      if (program === 'docker') return Effect.succeed(m.docker === 'absent' ? null : '/usr/bin/docker');
      return base.which(program);
    },
    readText: (path) => (path === DAEMON_JSON ? Effect.succeed(m.daemon) : base.readText(path)),
    editKeeping: (path, text) =>
      path === DAEMON_JSON
        ? Effect.sync(() => {
            m.daemon = text;
            return true;
          })
        : base.editKeeping(path, text),
    sleep: () => Effect.void,
    ...overrides,
  });

  const host: ReadinessHost = {
    lookup: () => Effect.succeed(m.hostResolves),
    get: (url) =>
      Effect.sync(() => {
        gets.push(url);
        return m.answers[url] ?? { status: 200 };
      }),
    resolverFiles: Effect.succeed(m.resolvers.map((r) => `nameserver ${r}`).concat('')),
    which: (program) => Effect.succeed(program === 'fusermount3' ? m.fuse3 : true),
  };

  return { machine: m, calls, gets, util, host };
}
