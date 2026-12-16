import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import * as codemode from '#backend/src/features/connectors/utils/codemode.ts';
import * as codeservice from '#backend/src/features/connectors/utils/codeservice.ts';
import * as connectors from '#backend/src/features/connectors/utils/connectors.ts';
import { act } from '#backend/src/features/sign-ins/utils/actions.ts';
import { SignIns } from '#backend/src/features/sign-ins/utils/signin.ts';
import { dig, testCtx, type TestCtx } from '#tests/support/accounts/agent.ts';

// supervisorctl as the tests see it: whether code-mode runs, and what was asked of it.
function home(): { ctx: TestCtx; asked: string[]; state: { running: boolean } } {
  const ctx = testCtx();
  mkdirSync(dirname(ctx.paths.codexConfig), { recursive: true });
  const asked: string[] = [];
  const state = { running: false };
  ctx.sh.answer = (argv) => {
    if (argv[0] !== 'supervisorctl') return undefined;
    const verb = argv.at(-2) ?? '';
    asked.push(verb);
    if (verb === 'start' || verb === 'stop') state.running = verb === 'start';
    return { code: 0, stdout: state.running ? 'code-mode RUNNING' : 'code-mode STOPPED', stderr: '' };
  };
  return { ctx, asked, state };
}

function codex(ctx: TestCtx): unknown {
  return Bun.TOML.parse(readFileSync(ctx.paths.codexConfig, 'utf8'));
}

describe('code mode', () => {
  test("is off by default and the page's switch turns it on", async () => {
    const { ctx } = home();
    expect(codemode.on(ctx)).toBe(false);
    expect(await act(ctx, new SignIns(ctx), { action: 'code-mode', on: true })).toBe('');
    expect(codemode.on(ctx)).toBe(true);
  });

  test('turning it on starts the service and points both CLIs at it', async () => {
    const { ctx, state } = home();
    writeFileSync(ctx.paths.codexConfig, 'model = "gpt"\n');
    expect(await codemode.turn(ctx, true)).toBe('');
    expect(state.running).toBe(true);
    expect(dig(codex(ctx), 'mcp_servers', 'code')).toEqual({ url: codeservice.URL });
    expect(dig(codex(ctx), 'model')).toBe('gpt');
    expect(ctx.sh.ran.some((c) => c.startsWith('claude mcp add-json code ') && c.includes(codeservice.URL))).toBe(true);
    expect(ctx.sh.ran.some((c) => c.startsWith('agent-config notes '))).toBe(true);
    expect(ctx.sh.execs[0]?.argv.slice(0, 3)).toEqual(['supervisorctl', '-c', ctx.env.supervisorConf]);
  });

  test('turning it off stops the service and removes code but keeps the connectors', async () => {
    const { ctx, state } = home();
    connectors.save(ctx, {
      linear: { url: connectors.CATALOG['linear']?.url ?? '', shared: true, command: ctx.paths.mcpRemote },
    });
    await codemode.turn(ctx, true);
    await codemode.turn(ctx, true); // once, however often it is turned on
    expect(readFileSync(ctx.paths.codexConfig, 'utf8').split('[mcp_servers.code]')).toHaveLength(2);
    ctx.sh.ran = [];
    await codemode.turn(ctx, false);
    const config = codex(ctx);
    expect(state.running).toBe(false);
    expect(dig(config, 'mcp_servers', 'code')).toBeUndefined();
    expect(dig(config, 'mcp_servers', 'linear')).toBeDefined();
    expect(ctx.sh.ran).toContain('claude mcp remove code -s user');
    expect(ctx.sh.ran.some((c) => c.includes('add-json'))).toBe(false);
  });

  test('the service follows the setting at start', async () => {
    const { ctx, asked, state } = home();
    state.running = true; // left running, e.g. by a setting changed by hand
    await codemode.follow(ctx);
    expect(state.running).toBe(false);
    await codemode.follow(ctx);
    expect(asked.filter((v) => v === 'stop')).toHaveLength(1); // nothing to do the second time
  });

  test('serve runs the service only while code mode is on', async () => {
    const { ctx } = home();
    const served: number[] = [];
    const run = () => {
      served.push(1);
      return Promise.resolve();
    };
    expect(await codemode.serve(ctx, run)).toBe(false);
    expect(served).toEqual([]);
    await codemode.turn(ctx, true);
    expect(await codemode.serve(ctx, run)).toBe(true);
    expect(served).toEqual([1]);
  });

  test('code is no connector name', async () => {
    const { ctx } = home();
    expect((await connectors.addCustom(ctx, 'code', 'https://mcp.example.com/mcp')).startsWith('Name:')).toBe(true);
  });
});
