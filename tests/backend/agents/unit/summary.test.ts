import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { memory, resources, t3Connect } from '#backend/src/features/agents/utils/summary.ts';
import { testCtx } from '#tests/support/accounts/agent.ts';

const GB = 2 ** 30;

function cgroup(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cgroup-'));
  writeFileSync(join(dir, 'memory.current'), String(3 * GB));
  writeFileSync(join(dir, 'memory.stat'), `anon 1\nactive_file ${GB}\ninactive_file ${GB / 2}\n`);
  writeFileSync(join(dir, 'memory.max'), String(12 * GB));
  return dir;
}

const NO_PROC = '/nonexistent/cgroup';

describe("the agent card's resources", () => {
  test('exclude the file cache and read the limit and the heavy jobs', () => {
    const ctx = testCtx();
    mkdirSync(dirname(ctx.paths.throttleStatus), { recursive: true });
    writeFileSync(
      ctx.paths.throttleStatus,
      JSON.stringify({ running: ['npm run build · web'], waiting: ['bun test · api'] }),
    );
    expect(resources(ctx, cgroup(), NO_PROC)).toEqual({
      usedMB: 1536,
      limitMB: 12288,
      running: ['npm run build · web'],
      waiting: ['bun test · api'],
      paused: 0,
    });
  });

  test("no limit is the machine's memory (the host agent); nothing readable is unknown", () => {
    const ctx = testCtx();
    const dir = cgroup();
    writeFileSync(join(dir, 'memory.max'), 'max\n');
    const r = resources(ctx, dir, NO_PROC, () => 64000);
    expect([r.limitMB, r.running]).toEqual([64000, []]);
    expect(memory('/nonexistent', NO_PROC)).toEqual({ used: null, limit: null });
  });

  test('memory is our own cgroup', () => {
    const dir = cgroup();
    const unit = join(dir, 'system.slice', 'agentlab-host-agent.service');
    mkdirSync(unit, { recursive: true });
    writeFileSync(join(unit, 'memory.current'), String(GB));
    writeFileSync(join(unit, 'memory.stat'), 'anon 1\n');
    writeFileSync(join(unit, 'memory.max'), 'max\n');
    const proc = join(dir, 'self-cgroup');
    writeFileSync(proc, '0::/system.slice/agentlab-host-agent.service\n');
    expect(memory(dir, proc, () => 64000)).toEqual({ used: 1024, limit: 64000 });
    writeFileSync(proc, '0::/\n'); // a container's own cgroup namespace
    expect(memory(dir, proc, () => 64000)).toEqual({ used: 1536, limit: 12288 });
    writeFileSync(proc, '0::/../../etc\n'); // never outside the cgroup tree
    expect(memory(dir, proc, () => 64000)).toEqual({ used: 1536, limit: 12288 });
  });
});

describe("the agent card's T3 Connect", () => {
  test('is what the watch wrote, and none before it has', () => {
    const ctx = testCtx();
    expect(t3Connect(ctx)).toBeNull();
    mkdirSync(dirname(ctx.paths.t3Connect), { recursive: true });
    writeFileSync(ctx.paths.t3Connect, JSON.stringify({ on: true, allowed: false, revoked: 2 }));
    expect(t3Connect(ctx)).toEqual({ on: true, allowed: false, revoked: 2 });
    writeFileSync(ctx.paths.t3Connect, JSON.stringify({ on: false, allowed: true, revoked: -1 }));
    expect(t3Connect(ctx)).toEqual({ on: false, allowed: true, revoked: 0 });
  });

  test('is none from a file that says nothing of it', () => {
    const ctx = testCtx();
    mkdirSync(dirname(ctx.paths.t3Connect), { recursive: true });
    for (const text of ['{"allowed": true}', 'not json', '[]']) {
      writeFileSync(ctx.paths.t3Connect, text);
      expect(t3Connect(ctx)).toBeNull();
    }
  });
});
