// What setup and doctor check of the machine itself: names and ports from the host and from a container, the auth backend
// at the address as written, daemon.json, Sysbox's version and fuse3; what setup fixes in its own run and what it stops on.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { Needs, OUT } from '#agentctl/src/core/util.ts';
import { daemonSettings, daemonWithDns } from '#agentctl/src/core/utils/daemon.ts';
import { SetupReadinessService } from '#agentctl/src/features/setup/readiness.service.ts';
import * as readiness from '#agentctl/src/features/setup/utils/readiness.ts';
import { StacksPinsService } from '#agentctl/src/features/stacks/index.ts';
import { healthy, machine, reported, type Machine } from '#tests/agentctl/support/machine.ts';
import { NETBIRD, quiet, resolve } from '#tests/agentctl/support/helpers.ts';

beforeEach(() => {
  quiet();
});
afterEach(() => {
  quiet();
});

const CFG = resolve(NETBIRD, {
  cluster__isolation: 'sysbox',
  auth__netbird: { address: '100.64.1.5', management_url: 'https://nb.example.com/api' },
});
const PEERS = 'https://nb.example.com/api/peers';
const noProblems = { problems: () => Effect.succeed([]) };

// the real readiness service over the fake machine
function serviceOn(m: Machine, answered: Record<string, readiness.HttpResult> = {}) {
  m.answers = { [PEERS]: { status: 401 }, ...answered }; // the machine is the caller's: it reads what the run did to it
  const its = machine(m);
  const service = SetupReadinessService.make(
    its.util,
    {
      candidate: () => Effect.succeed(true),
      missingBase: () => Effect.succeed([]),
      jre: () => Effect.succeed(''),
      ...noProblems,
    },
    StacksPinsService.make(its.util),
    its.host,
  );
  return { ...its, service };
}

const byId = (found: readiness.Finding[]): Record<string, readiness.Finding> =>
  Object.fromEntries(found.map((f) => [f.id, f]));
const failed = (found: readiness.Finding[]): string[] => found.filter((f) => !f.ok).map((f) => f.id);

describe('Reading what the machine says', () => {
  test('the container probe: its three answers and the resolvers that worked', () => {
    expect(readiness.parseProbe('dns=ok\nhttps=ok\nhttp=fail\nresolver=1.1.1.1\nresolver=8.8.8.8\n')).toEqual({
      dns: true,
      https: true,
      http: false,
      resolvers: ['1.1.1.1', '8.8.8.8'],
    });
    expect(readiness.parseProbe('dns=fail\n')).toMatchObject({ dns: false, https: false, resolvers: [] });
    expect(readiness.parseProbe('docker: Error response from daemon')).toBeNull();
  });

  test("resolvers a container could use: not the host's loopback stub, no zones, each once", () => {
    const resolv = `# comment\nnameserver 127.0.0.53\nnameserver 100.64.0.2\nnameserver fe80::1%eth0\nnameserver ::1\nnameserver 192.0.2.53\n`;
    expect(readiness.resolversOf([resolv, 'nameserver 192.0.2.53\nnameserver 198.51.100.4', undefined])).toEqual([
      '100.64.0.2',
      '192.0.2.53',
      '198.51.100.4',
    ]);
  });

  test("Docker gets the host's resolvers that answer in a container, else a public one, else none", () => {
    expect(readiness.pickDns(['1.1.1.1', '192.0.2.53'], ['100.64.0.2', '192.0.2.53'])).toMatchObject({
      dns: ['192.0.2.53'],
      source: expect.stringContaining("host's resolvers") as unknown,
    });
    expect(readiness.pickDns(['8.8.8.8'], ['100.64.0.2'])).toMatchObject({
      dns: ['8.8.8.8'],
      source: expect.stringContaining('public') as unknown,
    });
    expect(readiness.pickDns([], ['100.64.0.2'])).toBeNull();
  });

  test('Sysbox below the pin is fixed by the step; one Docker cannot run with is an error', () => {
    expect(readiness.sysboxFinding('0.7.1', '29.1.0')).toMatchObject({ ok: true });
    expect(readiness.sysboxFinding('0.8.0', '29.1.0')).toMatchObject({ ok: true });
    expect(readiness.sysboxFinding('0.6.7', '29.1.0')).toMatchObject({
      ok: false,
      level: 'error',
      remedy: 'install',
      message: expect.stringContaining('Docker 29.1.0 needs Sysbox 0.7.0+') as unknown,
    });
    // older, but Docker 28 runs with it: a warning
    expect(readiness.sysboxFinding('0.6.7', '28.0.4')).toMatchObject({
      ok: false,
      level: 'warning',
      remedy: 'install',
    });
    expect(readiness.versionOf('0.7.1-0.linux')).toEqual([0, 7, 1]);
    expect(readiness.atLeast([0, 7], [0, 7, 0])).toBe(true);
    expect(readiness.atLeast([0, 6, 9], [0, 7])).toBe(false);
  });

  test('daemon.json: absent or valid is fine, one agentctl cannot merge into is named, userns-remap conflicts with Sysbox', () => {
    expect(readiness.daemonFindings({}, false, 'sysbox')).toMatchObject([{ id: 'daemon-json', ok: true }]);
    const valid = readiness.daemonFindings({ runtimes: {}, 'log-driver': 'x' }, true, 'sysbox');
    expect(valid[0]?.message).toContain('keeps its other keys (runtimes, log-driver)');
    expect(readiness.daemonFindings(null, true, 'sysbox')).toMatchObject([
      { id: 'daemon-json', ok: false, level: 'error', remedy: null },
    ]);
    expect(readiness.daemonFindings({ 'userns-remap': 'default' }, true, 'sysbox').map((f) => f.id)).toEqual([
      'daemon-json',
      'daemon-userns',
    ]);
    expect(readiness.daemonFindings({ 'userns-remap': 'default' }, true, 'unconfined')).toHaveLength(1);
  });

  test("the management URL is checked as the gate asks: the right API wants a token, a 404 is not NetBird's", () => {
    for (const status of [200, 401, 403]) {
      expect(readiness.netbirdFinding('https://nb.example.com', { status })).toMatchObject({ ok: true });
    }
    const wrong = readiness.netbirdFinding('https://nb.example.com', { status: 404 });
    expect(wrong).toMatchObject({ ok: false, level: 'error', remedy: null });
    expect(wrong.message).toContain('https://nb.example.com/api/peers answered 404');
    expect(readiness.netbirdFinding('https://nb.example.com', { error: 'connection refused' }).message).toContain(
      'connection refused',
    );
  });

  test('daemon.json gets a dns of its own with every other key kept, and nothing is merged into what is not an object', () => {
    const merged = daemonWithDns(
      '{"runtimes":{"sysbox-runc":{"path":"/usr/bin/sysbox-runc"}},"log-driver":"json-file"}',
      ['1.1.1.1'],
    );
    expect(JSON.parse(merged ?? '')).toEqual({
      runtimes: { 'sysbox-runc': { path: '/usr/bin/sysbox-runc' } },
      'log-driver': 'json-file',
      dns: ['1.1.1.1'],
    });
    expect(JSON.parse(daemonWithDns(undefined, ['8.8.8.8']) ?? '')).toEqual({ dns: ['8.8.8.8'] });
    expect(daemonWithDns('{ not json', ['8.8.8.8'])).toBeNull();
    expect(daemonWithDns('[1]', ['8.8.8.8'])).toBeNull();
    expect(daemonSettings('')).toEqual({});
  });
});

describe('Inspect', () => {
  test('a healthy machine passes every check', async () => {
    const { service, gets } = serviceOn(healthy());
    const found = await Effect.runPromise(service.inspect(CFG, true));
    expect(failed(found)).toEqual([]);
    expect(found.map((f) => f.id)).toEqual(
      expect.arrayContaining([
        'host-dns',
        'egress-github.com',
        'egress-registry-1.docker.io',
        'auth-netbird',
        'daemon-json',
        'sysbox-version',
        'sysbox-fuse3',
        'docker-version',
        'container-dns',
        'container-https',
        'container-http',
      ]) as unknown as string[],
    );
    expect(gets).toContain(PEERS); // the URL was written with /api: it is asked once, at /api/peers, not /api/api/peers
    expect(gets.some((u) => u.includes('/api/api'))).toBe(false);
  });

  test('the report of the bad first install: each problem found, each with its fix, and who fixes it', async () => {
    const { service } = serviceOn(reported());
    const found = byId(await Effect.runPromise(service.inspect(CFG, true)));
    expect(found['container-dns']).toMatchObject({ ok: false, level: 'error', remedy: 'dns' });
    expect(found['container-dns']?.message).toContain("NetBird's");
    expect(found['sysbox-version']).toMatchObject({ ok: false, level: 'error', remedy: 'install' });
    expect(found['sysbox-fuse3']).toMatchObject({ ok: false, remedy: 'install' });
    expect(found['auth-netbird']).toMatchObject({ ok: true });
    expect(found['daemon-json']).toMatchObject({ ok: true });
    // names do not resolve in a container, so the ports cannot be judged yet
    expect(found['container-https']).toBeUndefined();
  });

  test('ports: 443 closed is an error, 80 closed only a warning (the builds use https)', async () => {
    const { service } = serviceOn({ ...healthy(), https: false, http: false });
    const found = byId(await Effect.runPromise(service.inspect(CFG, true)));
    expect(found['container-https']).toMatchObject({ ok: false, level: 'error', remedy: null });
    expect(found['container-http']).toMatchObject({ ok: false, level: 'warning' });
  });

  test('the host itself: names, and 443 to where the downloads are', async () => {
    const down = serviceOn({ ...healthy(), hostResolves: false });
    const found = byId(await Effect.runPromise(down.service.inspect(CFG, true)));
    expect(found['host-dns']).toMatchObject({ ok: false });
    expect(found['egress-github.com']).toBeUndefined(); // judged only when names resolve
    const blocked = serviceOn(healthy(), { 'https://github.com/': { error: 'connection timed out' } });
    expect(failed(await Effect.runPromise(blocked.service.inspect(CFG, true)))).toEqual(['egress-github.com']);
  });

  test('with Docker not installed yet: the host checks run, Docker is asked for its own repository, no container is', async () => {
    const { service, calls, gets } = serviceOn({ ...healthy(), docker: 'absent', sysbox: '' });
    const found = await Effect.runPromise(service.inspect(CFG, true));
    expect(failed(found)).toEqual([]);
    expect(gets).toContain('https://download.docker.com/');
    expect(found.some((f) => f.id.startsWith('container-'))).toBe(false);
    expect(calls.some((c) => c[0] === 'docker')).toBe(false);
  });

  test('doctor pulls nothing: a missing test image is a warning, not a failure', async () => {
    const { service, calls } = serviceOn({ ...healthy(), image: false });
    const found = byId(await Effect.runPromise(service.inspect(CFG)));
    expect(found['container-image']).toMatchObject({ ok: false, level: 'warning' });
    expect(found['container-image']?.message).toContain('not checked');
    expect(calls.some((c) => c[0] === 'docker' && c[1] === 'pull')).toBe(false);
  });

  test('the test container runs on a throwaway network that is removed, whatever it answers', async () => {
    const { service, calls } = serviceOn(healthy());
    await Effect.runPromise(service.inspect(CFG, true));
    const docker = calls.filter((c) => c[0] === 'docker').map((c) => c.slice(0, 3).join(' '));
    const at = (needle: string) => docker.findIndex((c) => c.startsWith(needle));
    expect(at('docker network create')).toBeLessThan(at('docker run'));
    expect(at('docker run')).toBeLessThan(at('docker network rm'));
  });
});

describe('Check: before anything changes', () => {
  test('what a step or the run fixes is only said; the rest of the machine passes', async () => {
    const { service } = serviceOn(reported());
    await Effect.runPromise(service.check(CFG));
    const said = OUT.messages.join('\n');
    expect(said).toContain('will fix: containers cannot resolve names');
    expect(said).toContain('will fix: Sysbox 0.6.7 is older than 0.7.1');
    expect(said).toContain('fusermount3');
  });

  test('every problem no step can fix comes in one stop, each with its fix', async () => {
    const m: Machine = { ...reported(), containersResolve: true, https: false, daemon: '{ not json', sysbox: '0.7.1' };
    const { service } = serviceOn(m, { [PEERS]: { status: 404 } });
    const error = await Effect.runPromise(Effect.flip(service.check(CFG)));
    expect(error).toBeInstanceOf(Needs);
    const lines = error.message.split('\n');
    expect(lines[0]).toContain('3 problems');
    expect(lines.filter((l) => l.startsWith('  - '))).toHaveLength(3);
    expect(error.message).toContain('port 443');
    expect(error.message).toContain('daemon.json is not a JSON object');
    expect(error.message).toContain('answered 404');
    expect(error.message.match(/\(fix: /g)).toHaveLength(3);
  });

  test("the host's own problems (apt, kernel) come with them", async () => {
    const its = machine({ ...healthy(), answers: { [PEERS]: { status: 401 } } });
    const service = SetupReadinessService.make(
      its.util,
      {
        candidate: () => Effect.succeed(true),
        missingBase: () => Effect.succeed([]),
        jre: () => Effect.succeed(''),
        problems: () =>
          Effect.succeed([
            ['host-sysbox', 'unsupported host: Sysbox needs Linux 5.12+, this is 5.4', 'upgrade the kernel'],
          ]),
      },
      StacksPinsService.make(its.util),
      its.host,
    );
    const error = await Effect.runPromise(Effect.flip(service.check(CFG)));
    expect(error.message).toContain('one problem');
    expect(error.message).toContain('needs Linux 5.12+, this is 5.4 (fix: upgrade the kernel)');
  });
});

describe('Settle: fixing what the run can', () => {
  test("containers that cannot resolve get Docker's dns: a public one when none of the host's resolvers answers inside one", async () => {
    const m: Machine = { ...reported(), resolvers: ['127.0.0.53', '100.64.0.2'], reachable: ['1.1.1.1', '8.8.8.8'] };
    const { service, calls } = serviceOn(m);
    await Effect.runPromise(service.settle(CFG));
    // merged, not overwritten: Sysbox's runtime and the admin's keys are still there
    expect(JSON.parse(m.daemon ?? '')).toEqual({
      'log-driver': 'json-file',
      runtimes: { 'sysbox-runc': { path: '/usr/bin/sysbox-runc' } },
      dns: ['1.1.1.1', '8.8.8.8'],
    });
    expect(calls.filter((c) => c[0] === 'systemctl')).toEqual([['systemctl', 'restart', 'docker']]);
    const lines = OUT.messages.filter((l) => l.includes("containers couldn't resolve names"));
    expect(lines).toHaveLength(1); // one line per fix
    expect(lines[0]).toContain("set Docker's dns to 1.1.1.1, 8.8.8.8 (public resolvers");
  });

  test("the host's own resolvers are used when containers can reach them, and the restart is said when containers run", async () => {
    const m: Machine = { ...reported(), running: 3 };
    const { service } = serviceOn(m);
    await Effect.runPromise(service.settle(CFG));
    expect((JSON.parse(m.daemon ?? '') as { dns?: string[] }).dns).toEqual(['203.0.113.7']);
    const line = OUT.messages.find((l) => l.includes("containers couldn't resolve names")) ?? '';
    expect(line).toContain("(the host's resolvers that containers can reach)");
    expect(line).toContain('its 3 running containers restarted with it');
  });

  test('a rerun after the fix does nothing again: no second restart, daemon.json as the first run left it', async () => {
    const m = reported();
    const { service, calls } = serviceOn(m);
    await Effect.runPromise(service.settle(CFG));
    const left = m.daemon;
    OUT.messages.length = 0;
    await Effect.runPromise(service.settle(CFG));
    expect(calls.filter((c) => c[0] === 'systemctl')).toHaveLength(1);
    expect(m.daemon).toBe(left);
    expect(OUT.messages).toEqual([]);
  });

  test('nothing to fix, nothing touched: no restart, daemon.json as it was', async () => {
    const m = healthy();
    const before = m.daemon;
    const { service, calls } = serviceOn(m);
    await Effect.runPromise(service.settle(CFG));
    expect(m.daemon).toBe(before);
    expect(calls.some((c) => c[0] === 'systemctl')).toBe(false);
    expect(OUT.messages).toEqual([]);
  });

  test('no resolver answers in a container: setup stops, says so, and leaves daemon.json and Docker alone', async () => {
    const m: Machine = { ...reported(), reachable: [] };
    const before = m.daemon;
    const { service, calls } = serviceOn(m);
    const error = await Effect.runPromise(Effect.flip(service.settle(CFG)));
    expect(error).toBeInstanceOf(Needs);
    expect(error.message).toContain('none answered inside a container');
    expect(m.daemon).toBe(before);
    expect(calls.some((c) => c[0] === 'systemctl')).toBe(false);
  });

  test("a dns daemon.json already has that does not work is the admin's to fix, not overwritten", async () => {
    const m: Machine = { ...reported(), daemon: JSON.stringify({ dns: ['198.51.100.9'] }) };
    const before = m.daemon;
    const { service } = serviceOn(m);
    const error = await Effect.runPromise(Effect.flip(service.settle(CFG)));
    expect(error.message).toContain('containers cannot resolve names');
    expect(m.daemon).toBe(before);
  });

  test('a daemon.json that is not JSON is never touched, and stops setup', async () => {
    const m: Machine = { ...reported(), daemon: '{ not json' };
    const { service } = serviceOn(m);
    const error = await Effect.runPromise(Effect.flip(service.settle(CFG)));
    expect(error.message).toContain('daemon.json is not a JSON object');
    expect(m.daemon).toBe('{ not json');
  });

  test('a stopped Docker is started, then checked', async () => {
    const m: Machine = { ...healthy(), docker: 'down' };
    const { service, calls } = serviceOn(m);
    await Effect.runPromise(service.settle(CFG));
    expect(calls).toContainEqual(['systemctl', 'enable', '--now', 'docker']);
    expect(OUT.messages.join('\n')).toContain('Docker was not running: started it');
  });

  test('Sysbox and fuse3 are left to their install step, which setup does not stop for', async () => {
    const { service } = serviceOn({ ...healthy(), sysbox: '0.6.7', fuse3: false });
    await Effect.runPromise(service.settle(CFG));
  });

  test('a port that stays closed after the DNS fix still stops setup', async () => {
    const m: Machine = { ...reported(), https: false };
    const { service } = serviceOn(m);
    const error = await Effect.runPromise(Effect.flip(service.settle(CFG)));
    expect(error.message).toContain('port 443');
    expect(error.message).not.toContain('resolve names');
    expect((JSON.parse(m.daemon ?? '') as { dns?: string[] }).dns).toBeDefined(); // the DNS was fixed first
  });
});
