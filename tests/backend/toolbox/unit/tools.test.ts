// The agent's CLIs: each moved to its newest release a week old, checked, and rolled back and held when the check fails.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FEEDS, type Published } from '@agentlab/platform/releases';
import { Effect, Layer } from 'effect';
import { ToolboxExecService } from '#backend/src/features/toolbox/exec.service.ts';
import { ToolboxToolsService } from '#backend/src/features/toolbox/tools.service.ts';
import type { Ran } from '#backend/src/features/toolbox/utils/exec.ts';
import { TOOLS, type Tool } from '#backend/src/features/toolbox/utils/tools.ts';

const NOW = Date.parse('2026-12-03T00:00:00Z');
const day = 86_400_000;

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tools-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// A tool whose installs land the version asked for, unless it is in `broken` (then the binary reports nothing).
class Fake {
  have: string;
  readonly broken: string[];
  calls: string[] = [];
  constructor(have: string, broken: string[] = []) {
    this.have = have;
    this.broken = broken;
  }
  run = (cmd: readonly string[]): Effect.Effect<Ran> => {
    const line = cmd.at(-1) ?? '';
    this.calls.push(line);
    const asked = / demo (\S+)$/.exec(line)?.[1];
    if (asked) this.have = asked;
    if (line.includes('demo --version')) {
      const said = this.broken.includes(this.have) ? '' : `demo ${this.have}`;
      return Effect.succeed({ code: said ? 0 : 127, stdout: said });
    }
    return Effect.succeed({ code: 0, stdout: '' });
  };
}

// The tools service over the fake's commands.
const withTools = <A, E>(f: Fake, body: (tools: ToolboxToolsService['Service']) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.flatMap(Effect.service(ToolboxToolsService), body).pipe(
      Effect.provide(
        ToolboxToolsService.layer.pipe(
          Layer.provide(Layer.succeed(ToolboxExecService, ToolboxExecService.of({ run: f.run }))),
        ),
      ),
    ),
  );

function tool(feed: Published[]): Tool {
  return {
    key: 'demo',
    label: 'Demo',
    feed: () => Promise.resolve(feed),
    installed: { command: 'demo' },
    install: (p) => `install demo ${p.version}`,
    versionCmd: 'demo',
  };
}

const rel = (version: string, daysOld: number): Published => ({ version, at: NOW - daysOld * day, tag: `v${version}` });

test('takes the newest release a week old, never a fresher one', async () => {
  const f = new Fake('1.0.0');
  const feed = [rel('1.0.0', 40), rel('1.1.0', 8), rel('1.2.0', 2)];
  await withTools(f, (tools) =>
    Effect.gen(function* checking() {
      const state = yield* tools.readState(join(dir, 'none.json'));
      expect(yield* tools.updateTool(FEEDS, tool(feed), state, NOW)).toBe('updated');
      expect(f.have).toBe('1.1.0');
      expect(state.versions['demo']).toBe('1.1.0');
      expect(yield* tools.updateTool(FEEDS, tool(feed), state, NOW)).toBe('current');
      expect(yield* tools.updateTool(FEEDS, tool(feed), state, NOW + 5 * day)).toBe('updated');
      expect(f.have).toBe('1.2.0');
    }),
  );
});

test('a tool with no grace period takes a release the day it is out', async () => {
  const f = new Fake('1.0.0');
  const feed = [rel('1.0.0', 40), rel('1.1.0', 0)];
  await withTools(f, (tools) =>
    Effect.gen(function* checking() {
      const state = yield* tools.readState(join(dir, 'none.json'));
      expect(yield* tools.updateTool(FEEDS, { ...tool(feed), graceMs: 0 }, state, NOW)).toBe('updated');
      expect(f.have).toBe('1.1.0');
    }),
  );
});

test('T3 has no grace period; every other tool keeps the week', () => {
  expect(TOOLS.find((t) => t.key === 't3')?.graceMs).toBe(0);
  expect(TOOLS.filter((t) => t.key !== 't3').every((t) => t.graceMs === undefined)).toBe(true);
});

test('a release that fails its check is rolled back and held until a newer one is out', async () => {
  const f = new Fake('1.0.0', ['1.1.0']);
  const feed = [rel('1.0.0', 40), rel('1.1.0', 8)];
  await withTools(f, (tools) =>
    Effect.gen(function* checking() {
      const state = yield* tools.readState(join(dir, 'none.json'));
      expect(yield* tools.updateTool(FEEDS, tool(feed), state, NOW)).toBe('held');
      expect(f.have).toBe('1.0.0');
      expect(f.calls.filter((c) => c.includes('install demo'))).toHaveLength(2); // the new one, then back
      expect(state.held['demo']).toMatchObject({
        version: '1.1.0',
        previous: '1.0.0',
        check: 'version',
        label: 'Demo',
      });
      expect(state.held['demo']?.log).toContain('installed nothing instead of 1.1.0');

      f.calls = [];
      expect(yield* tools.updateTool(FEEDS, tool(feed), state, NOW + day)).toBe('held');
      expect(f.calls.filter((c) => c.includes('install demo'))).toEqual([]); // not tried again

      expect(yield* tools.updateTool(FEEDS, tool([...feed, rel('1.1.1', 8)]), state, NOW + day)).toBe('updated');
      expect(f.have).toBe('1.1.1');
      expect(state.held['demo']).toBeUndefined();
    }),
  );
});

test('every round is written down for the hub; a feed that fails leaves that tool alone', async () => {
  const f = new Fake('1.0.0', ['1.1.0']);
  const path = join(dir, 'tools.json');
  const down: Tool = { ...tool([]), key: 'down', feed: () => Promise.reject(new Error('feed down')) };
  const out = await withTools(f, (tools) => tools.updateAll(FEEDS, [tool([rel('1.1.0', 9)]), down], path));
  expect(out).toEqual({ demo: 'held', down: 'failed' });
  expect(f.calls[0]).toContain('tidy_tools');
  const saved = JSON.parse(readFileSync(path, 'utf8')) as { held: Record<string, { version: string }> };
  expect(saved.held['demo']?.version).toBe('1.1.0');
});

test("herdr's version and digest reach bash as quoted words, whatever they hold", () => {
  const herdr = TOOLS.find((t) => t.key === 'herdr');
  const sha = 'a1'.repeat(32);
  expect(herdr?.install({ version: '1.2.3', digest: `sha256:${sha}` })).toBe(`install_herdr '1.2.3' '${sha}'`);
  expect(herdr?.install({ version: '1.2.3' })).toBe("install_herdr '1.2.3' ''");
  const hostile = herdr?.install({ version: '1.2.3', digest: "sha256:x'; touch /tmp/pwned; echo '" }) ?? '';
  expect(hostile).toBe(`install_herdr '1.2.3' 'x'\\''; touch /tmp/pwned; echo '\\'''`);
});

test('every CLI the image ships has a feed, an installer and a check', () => {
  expect(TOOLS.map((t) => t.key)).toEqual([
    'claude',
    't3',
    'herdr',
    'bun',
    'codex',
    'playwright-mcp',
    'mcp-remote',
    'eas',
    'teamclaude',
  ]);
  for (const t of TOOLS) expect(t.install({ version: '1.2.3' })).toContain('1.2.3');
  const tools = readFileSync(join(import.meta.dir, '..', '..', '..', '..', 'image', 'tools.sh'), 'utf8');
  for (const fn of ['install_claude', 'install_t3', 'install_herdr', 'install_bun', 'bun_tool', 'tidy_tools'])
    expect(tools).toContain(`${fn}() {`);
});
