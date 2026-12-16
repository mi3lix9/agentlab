// Ported from host/tests/test_host.py: PickPackage, HostTunnel, SysboxInstall (host/install's shell steps, which stay
// shell), ExampleCluster; and the boot-time mounts (host/bin/agentlab-disks).
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ClusterJson } from '@agentlab/platform/cluster';
import { pathsOf } from '#backend/src/core/utils/host-settings.ts';
import { REPO } from '#tests/support/repo.ts';

const INSTALL = join(REPO, 'host', 'install');
const hasInstall = existsSync(INSTALL); // the check's copy of the workspace has no host/ folder

// A folder with fake commands that log their calls; [PATH, the calls file].
function fakeBin(commands: Record<string, string>): { path: string; calls: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'install-'));
  const calls = join(dir, 'calls');
  mkdirSync(join(dir, 'bin'));
  for (const [name, body] of Object.entries(commands)) {
    const file = join(dir, 'bin', name);
    writeFileSync(file, `#!/bin/bash\n${body.replaceAll('$CALLS', calls)}\n`);
    chmodSync(file, 0o755);
  }
  return { path: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`, calls, dir };
}

function bash(line: string, path: string): { code: number; out: string } {
  const p = Bun.spawnSync(['bash', '-c', line], { env: { ...process.env, PATH: path } });
  return { code: p.exitCode, out: p.stdout.toString() };
}

const callsOf = (file: string): string[] =>
  existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];

describe.skipIf(!hasInstall)('pick_package (lib.sh), under pipefail with an apt-cache that keeps writing (#17)', () => {
  function pick(policy: Record<string, string>): { code: number; out: string } {
    const cases = Object.entries(policy)
      .map(([pkg, c]) => `  ${pkg}) echo "${pkg}:"; echo "  Candidate: ${c}"; seq 1 200000;;`)
      .join('\n');
    const bin = fakeBin({ 'apt-cache': `case "$2" in\n${cases}\nesac` });
    // ls() stubbed so no apt-get update runs
    return bash(
      `source "${join(INSTALL, 'lib.sh')}"; ls() { :; }; pick_package openjdk-21-jre-headless openjdk-25-jre-headless openjdk-17-jre-headless`,
      bin.path,
    );
  }

  test('finds the first available despite a long policy', () => {
    for (let i = 0; i < 5; i += 1) {
      const out = pick({ 'openjdk-21-jre-headless': '21.0.13+9-1~deb13u2', 'openjdk-25-jre-headless': '25.0.5' });
      expect([out.code, out.out.trim()]).toEqual([0, 'openjdk-21-jre-headless']);
    }
  });

  test('skips packages without a candidate', () => {
    const out = pick({ 'openjdk-21-jre-headless': '(none)', 'openjdk-25-jre-headless': '25.0.5+8-1~deb13u1' });
    expect(out.out.trim()).toBe('openjdk-25-jre-headless');
  });

  test('none available', () => {
    expect(pick({ 'openjdk-21-jre-headless': '(none)' }).code).toBe(1);
  });
});

describe.skipIf(!hasInstall)("the host's own cloudflared (40-cloudflared.sh)", () => {
  function retire(unitText: string): { out: string; calls: string[] } {
    const bin = fakeBin({ systemctl: 'echo "systemctl $*" >> $CALLS\nexit 0' });
    const unit = join(bin.dir, 'cloudflared.service');
    writeFileSync(unit, unitText);
    const ran = bash(`source "${join(INSTALL, '40-cloudflared.sh')}" && retire_host_tunnel "${unit}"`, bin.path);
    expect(ran.code).toBe(0);
    return { out: ran.out, calls: callsOf(bin.calls) };
  }

  test('ours stops', () => {
    const { out, calls } = retire(
      `ExecStart=/bin/sh -c 'TUNNEL_TOKEN="$(cat /srv/agentlab/secrets/cloudflare-tunnel.token)" exec x'`,
    );
    expect(calls).toContain('systemctl disable -q --now cloudflared');
    expect(out).toContain('host cloudflared stopped');
  });

  test("someone else's stays", () => {
    const { out, calls } = retire('ExecStart=/usr/bin/cloudflared tunnel run --token-file /etc/other/token');
    expect(calls.filter((c) => c.includes('disable'))).toEqual([]);
    expect(out).toBe('');
  });
});

describe.skipIf(!hasInstall)("Sysbox's old drop-in (20-sysbox.sh)", () => {
  function remove(text?: string): { out: string; calls: string[]; dropin: string } {
    const bin = fakeBin({ systemctl: 'echo "systemctl $*" >> $CALLS' });
    const dropin = join(bin.dir, 'sysbox-mgr.service.d', 'agentlab.conf');
    mkdirSync(dirname(dropin));
    if (text !== undefined) writeFileSync(dropin, text);
    // the script needs the pin agentctl install gives it to be sourced; removing a drop-in does not use it
    const ran = bash(
      `export AGENTLAB_SYSBOX_VERSION=0.0.0; source "${join(INSTALL, '20-sysbox.sh')}" && remove_old_dropin "${dropin}"`,
      bin.path,
    );
    expect(ran.code).toBe(0);
    return { out: ran.out, calls: callsOf(bin.calls), dropin };
  }

  test('the old drop-in goes and Sysbox restarts', () => {
    const { out, calls, dropin } = remove(
      '[Service]\nExecStart=\nExecStart=/usr/bin/sysbox-mgr --subid-range-size 262144\n',
    );
    expect(existsSync(dropin)).toBe(false);
    expect(existsSync(dirname(dropin))).toBe(false);
    expect(calls).toEqual(['systemctl daemon-reload', 'systemctl restart sysbox']);
    expect(out).toContain('removed');
  });

  test("someone else's drop-in stays", () => {
    const { out, calls, dropin } = remove('[Service]\nEnvironment=FOO=1\n');
    expect(existsSync(dropin)).toBe(true);
    expect([out, calls]).toEqual(['', []]);
  });

  test('nothing to do without one', () => {
    const { out, calls } = remove();
    expect([out, calls]).toEqual(['', []]);
  });

  test('no sysbox-mgr options are written', () => {
    expect(readFileSync(join(INSTALL, '20-sysbox.sh'), 'utf8')).not.toContain('ExecStart=');
  });
});

const example = join(REPO, 'cluster.example.json');
test.skipIf(!existsSync(example))("the host reads agentctl's cluster.json (cluster.example.json)", () => {
  const cfg = ClusterJson.parse(JSON.parse(readFileSync(example, 'utf8')));
  expect(cfg.data).toBe('/srv/agentlab');
  expect(cfg.agents[0]?.path).toBe('/srv/agentlab/agents/admin');
  expect(pathsOf(cfg.data).socket).toBe('/srv/agentlab/hub/host.sock');
});

const DISKS = join(REPO, 'host', 'bin', 'agentlab-disks');

describe.skipIf(!existsSync(DISKS))("boot-time mounts and binds (host/bin/agentlab-disks, agentctl's list)", () => {
  // `mounted`: the mount points that are mounted already; blkid says btrfs for amy's image, ext4 for the rest; a mount
  // at a path ending in "cal" fails
  function boot(list: string, mounted: string[]): { code: number; out: string; err: string; calls: string[] } {
    const bin = fakeBin({
      mountpoint: `for m in ${mounted.map((m) => `"${m}"`).join(' ')}; do [ "$2" = "$m" ] && exit 0; done; exit 1`,
      blkid: 'case "${@: -1}" in *amy.img) echo btrfs ;; *) echo ext4 ;; esac',
      modprobe: 'echo "modprobe $*" >> $CALLS',
      mount: 'echo "mount $*" >> $CALLS; case "${@: -1}" in *cal) echo "wrong fs type"; exit 32 ;; esac',
    });
    try {
      const p = Bun.spawnSync(['bash', DISKS, list], { env: { ...process.env, PATH: bin.path } });
      return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString(), calls: callsOf(bin.calls) };
    } finally {
      rmSync(bin.dir, { recursive: true, force: true });
    }
  }

  test('mounts what is not mounted, btrfs compressed; a missing or mid-shrink image fails the unit', () => {
    const data = mkdtempSync(join(tmpdir(), 'mount-'));
    try {
      mkdirSync(join(data, 'disks'));
      for (const n of ['amy', 'ben', 'cal', 'dan']) writeFileSync(join(data, 'disks', `${n}.img`), '');
      writeFileSync(join(data, 'disks', 'ben.img.shrink-undo'), '');
      const at = (n: string): string => join(data, 'people', n);
      const img = (n: string): string => join(data, 'disks', `${n}.img`);
      const list = join(data, 'mounts');
      writeFileSync(list, ['amy', 'ben', 'cal', 'dan', 'eve'].map((n) => `image\t${img(n)}\t${at(n)}\n`).join(''));
      const got = boot(list, [at('dan')]);
      expect(got.code).toBe(1);
      expect(got.calls).toEqual([
        'modprobe btrfs',
        `mount -o loop,noatime,compress=zstd:1 ${img('amy')} ${at('amy')}`,
        `mount -o loop,noatime ${img('cal')} ${at('cal')}`,
      ]);
      expect(got.out.trim().split('\n')).toEqual([
        `mounted ${img('amy')} at ${at('amy')}`,
        `${img('cal')}: wrong fs type`,
      ]);
      expect(got.err.trim().split('\n')).toEqual([
        `${img('ben')} was mid-shrink: run agentctl apply, which checks it and rolls it back if needed`,
        `${img('eve')} missing: run agentctl apply`,
      ]);
      expect(existsSync(at('amy'))).toBe(true);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('after the pool: each folder moved into it, bound where it belongs; one not moved yet stays as it is', () => {
    const data = mkdtempSync(join(tmpdir(), 'bind-'));
    try {
      const sub = (n: string): string => join(data, 'agents', '.agentlab', n);
      mkdirSync(sub('host-agent'), { recursive: true });
      mkdirSync(sub('releases'), { recursive: true });
      const list = join(data, 'mounts');
      writeFileSync(
        list,
        [
          `image\t${join(data, 'pool.img')}\t${join(data, 'agents')}`,
          `bind\t${sub('host-agent')}\t${join(data, 'hostagent')}`,
          `bind\t${sub('backups')}\t${join(data, 'backups')}`,
          `bind\t${sub('releases')}\t${join(data, 'releases')}`,
        ].join('\n') + '\n',
      );
      const got = boot(list, [join(data, 'agents'), join(data, 'releases')]);
      expect(got.code).toBe(0);
      expect(got.calls).toEqual([`mount --bind ${sub('host-agent')} ${join(data, 'hostagent')}`]);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('no list yet, nothing to mount', () => {
    const got = boot('/nonexistent/mounts', []);
    expect([got.code, got.out.trim()]).toEqual([0, 'no /nonexistent/mounts; nothing to mount']);
  });
});
