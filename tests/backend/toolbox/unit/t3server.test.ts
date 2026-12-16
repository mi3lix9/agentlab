import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KEY_HEADER } from '@agentlab/core/accounts';
import { Effect } from 'effect';
import { ToolboxFailed } from '#backend/src/features/toolbox/errors.ts';
import { ToolboxT3Client } from '#backend/src/features/toolbox/t3.client.ts';

const home = mkdtempSync(join(tmpdir(), 't3server-'));
let server: ReturnType<typeof Bun.serve>;
const seen: { path: string; key: string }[] = [];
let busy = false;

beforeAll(() => {
  mkdirSync(join(home, '.config', 'agent'), { recursive: true });
  writeFileSync(join(home, '.config', 'agent', 'accounts-key'), 'k3y\n');
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      seen.push({ path, key: req.headers.get(KEY_HEADER) ?? '' });
      if (path === '/api/t3/busy') return Response.json({ busy });
      if (path === '/api/t3/health') return Response.json({ up: true });
      if (path === '/api/t3/restart') return Response.json({ ok: true });
      return new Response('no', { status: 404 });
    },
  });
});

afterAll(async () => {
  await server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

test("T3's state is asked of the Accounts app with the agent's key", async () => {
  const t3 = ToolboxT3Client.make({ base: `http://127.0.0.1:${server.port}`, home });
  busy = true;
  expect(await Effect.runPromise(t3.busy)).toBe(true);
  busy = false;
  expect(await Effect.runPromise(t3.busy)).toBe(false);
  expect(await Effect.runPromise(t3.up)).toBe(true);
  await Effect.runPromise(t3.restart);
  expect(seen.map((s) => s.path)).toEqual(['/api/t3/busy', '/api/t3/busy', '/api/t3/health', '/api/t3/restart']);
  expect(new Set(seen.map((s) => s.key))).toEqual(new Set(['k3y']));
});

test('an Accounts app that does not answer is a failure, not an idle T3', async () => {
  const gone = Bun.serve({ port: 0, fetch: () => new Response('') });
  const base = `http://127.0.0.1:${gone.port}`;
  await gone.stop(true);
  const failed = await Effect.runPromise(Effect.flip(ToolboxT3Client.make({ base, home, timeoutMs: 2_000 }).busy));
  expect(failed).toBeInstanceOf(ToolboxFailed);
});
