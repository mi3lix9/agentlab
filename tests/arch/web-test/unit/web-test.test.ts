// apps/web/test.sh's browser runs label what they start with their owner and reap what a dead run left: a killed run
// (SIGKILL, a timeout's kill) once left throwaway hubs running for hours on a mounted worktree.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..', '..', '..');
let dir = '';
let log = '';

// A docker that lists the containers and images in $FAKE_LISTING ("kind owner name"), and logs every call.
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'web-test-sh-'));
  log = join(dir, 'calls');
  const fake = `#!/bin/sh
echo "$*" >> "${log}"
case "$1" in
  ps) kind=ps ;;
  images) kind=images ;;
  *) exit 0 ;;
esac
want=""
for a in "$@"; do case "$a" in label=agentlab.check.owner=*) want="\${a#label=agentlab.check.owner=}" ;; esac; done
case " $* " in *" -q "*|*" -aq "*|*Repository*) col=3 ;; *) col=2 ;; esac
while read -r k owner name; do
  [ "$k" = "$kind" ] || continue
  [ -z "$want" ] || [ "$want" = "$owner" ] || continue
  if [ "$col" = 3 ]; then echo "$name"; else echo "$owner"; fi
done < "$FAKE_LISTING"
`;
  writeFileSync(join(dir, 'docker'), fake);
  chmodSync(join(dir, 'docker'), 0o755);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function ownerOf(pid: number): string {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return `${hostname()}:${pid}:${stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19]}`;
}

function reap(listing: string): string[] {
  writeFileSync(log, '');
  writeFileSync(join(dir, 'listing'), listing);
  const run = Bun.spawnSync([join(ROOT, 'apps/web/test.sh'), 'reap'], {
    env: { ...process.env, PATH: `${dir}:${process.env['PATH']}`, FAKE_LISTING: join(dir, 'listing') },
  });
  expect(run.exitCode).toBe(0);
  return readFileSync(log, 'utf8').split('\n').filter(Boolean);
}

test('reap removes the containers of a run that is dead and leaves the run that is alive', () => {
  const dead = `${hostname()}:999999:1`;
  const alive = ownerOf(process.pid);
  const calls = reap(`ps ${dead} a1\nps ${alive} b1\n`);
  expect(calls.some((c) => c.startsWith('rm -f') && c.includes('a1'))).toBe(true);
  expect(calls.some((c) => c.startsWith('rm -f') && c.includes('b1'))).toBe(false);
});

test('reap leaves a pid that another process took over, and runs of another host', () => {
  // the same pid as this process, but another start time: not the run that owned it, so it is dead
  const reused = `${hostname()}:${process.pid}:1`;
  expect(reap(`ps ${reused} c1\n`).some((c) => c.startsWith('rm -f'))).toBe(true);
  expect(reap('ps elsewhere:999999:1 d1\n').some((c) => c.startsWith('rm -f'))).toBe(false);
});

test('reap removes the image tags of a dead run too', () => {
  const calls = reap(`images ${hostname()}:999999:1 agentlab/hub:run-1\n`);
  expect(calls.some((c) => c.startsWith('rmi') && c.includes('agentlab/hub:run-1'))).toBe(true);
});
