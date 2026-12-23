// The launcher (cli/agentctl): a release built for HEAD, and for an accepted overlay.
import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IN_GIT, LAUNCHER, REPO, run } from '#tests/agentctl/support/launcher.ts';

describe('Launcher', () => {
  test.skipIf(!IN_GIT || process.getuid?.() !== 0)(
    'it builds the release for HEAD once, and another for an accepted overlay, full or partial',
    () => {
      const d = mkdtempSync(join(tmpdir(), 'agentctl-launcher-'));
      try {
        mkdirSync(`${d}/bun/1.4.5`, { recursive: true });
        symlinkSync(process.execPath, `${d}/bun/1.4.5/bun`);
        symlinkSync('1.4.5', `${d}/bun/current`);
        writeFileSync(`${d}/cluster.toml`, `[cluster]\nname = "t"\ndata = "${d}/data"\n`);
        const env = {
          AGENTLAB_RELEASES: `${d}/rel`,
          AGENTLAB_BUN_ROOT: `${d}/bun`,
          AGENTLAB_CONFIG: `${d}/cluster.toml`,
        };
        const head = run(['git', '-C', REPO, 'rev-parse', 'HEAD']).out.trim();
        const first = run([LAUNCHER, '--help'], env);
        expect(first.code).toBe(0);
        expect(first.out).toMatch(/agentctl: built release [0-9a-f]{8} in \d+s \(unpack \d+s, install \d+s, /);
        expect(first.out).toContain('built, web and commands');
        expect(first.out).toContain('web app built, ');
        expect(first.out).toMatch(/agent commands \(\d+ built, 0 reused\)/);
        // the packages are cached in the install's own folder, not HOME's: every build then finds them
        expect(readdirSync(`${d}/bun/cache`).length).toBeGreaterThan(0);
        expect(readlinkSync(`${d}/rel/current`)).toBe(`${head}-none`);
        expect(existsSync(`${d}/rel/${head}-none/.built`)).toBe(true);
        // built for containers that mount it: the web app is in it and the marker says so
        expect(existsSync(`${d}/rel/${head}-none/apps/backend/static/index.html`)).toBe(true);
        expect(readFileSync(`${d}/rel/${head}-none/.layout`, 'utf8').trim()).toBe('3');
        expect(existsSync(`${d}/rel/${head}-none/bin/agent-worker`)).toBe(true); // the agents' commands
        // the first release seeds this install's own pins: later pulls keep them
        const images = (path: string): object => (JSON.parse(readFileSync(path, 'utf8')) as { images: object }).images;
        expect(images(`${d}/data/state/deps/pins.json`)).toEqual(images(`${REPO}/versions.json`));
        const lock = run(['sh', '-c', `git -C ${REPO} show HEAD:bun.lock | sha256sum | cut -c1-64`]).out.trim();
        mkdirSync(`${d}/data/state/deps/overlay`, { recursive: true });
        writeFileSync(`${d}/data/state/deps/overlay/overlay.json`, `{"baseLock": "${lock}", "npm": {}}\n`);
        const second = run([LAUNCHER, '--help'], env);
        expect(second.code).toBe(0);
        // the next release of the same code takes the last one's template, web app and agent commands
        expect(second.out).toContain('reused, web and commands');
        expect(second.out).toContain('web app reused, ');
        expect(second.out).toMatch(/agent commands \(0 built, \d+ reused\)/);
        expect(existsSync(`${d}/rel/${readlinkSync(`${d}/rel/current`)}/bin/agent-worker`)).toBe(true);
        const full = readlinkSync(`${d}/rel/current`);
        expect(full).toMatch(new RegExp(`^${head}-[0-9a-f]{12}$`));
        // made against another lock: a release of its own that takes the pins, not the packages, and says which
        const traefik = 'traefik:v99.0.0';
        writeFileSync(
          `${d}/data/state/deps/overlay/overlay.json`,
          JSON.stringify({ baseLock: '0000', npm: { zod: '99.0.0' }, images: { traefik } }, null, 2),
        );
        const partial = run([LAUNCHER, '--help'], env);
        expect(partial.code).toBe(0);
        expect(partial.out).toContain('(zod 99.0.0) are skipped');
        const name = readlinkSync(`${d}/rel/current`);
        expect(name).toMatch(new RegExp(`^${head}-[0-9a-f]{12}-partial$`));
        expect(name).not.toBe(full);
        expect(readFileSync(`${d}/rel/${name}/versions.json`, 'utf8')).toContain(traefik);
        expect(readFileSync(`${d}/data/state/deps/pins.json`, 'utf8')).toContain(traefik);
        expect(readFileSync(`${d}/rel/${name}/bun.lock`, 'utf8')).toBe(
          run(['git', '-C', REPO, 'show', 'HEAD:bun.lock']).out,
        );
        // held after a rollback: current stays, the partial release isn't built again
        rmSync(`${d}/rel/current`);
        symlinkSync(full, `${d}/rel/current`);
        writeFileSync(`${d}/rel/held`, `${name}\n`);
        expect(run([LAUNCHER, '--help'], env).code).toBe(0);
        expect(readlinkSync(`${d}/rel/current`)).toBe(full);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
