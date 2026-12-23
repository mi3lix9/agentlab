import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as codeindex from '#backend/src/features/code-index/utils/codeindex.ts';
import * as codemode from '#backend/src/features/connectors/utils/codemode.ts';
import { agentEnv } from '#backend/src/core/utils/agent-env.ts';
import { act } from '#backend/src/features/sign-ins/utils/actions.ts';
import { page } from '#backend/src/features/sign-ins/utils/page.ts';
import { SignIns } from '#backend/src/features/sign-ins/utils/signin.ts';
import { dig, testCtx, type TestCtx } from '#tests/support/accounts/agent.ts';

afterEach(() => {
  codeindex.forgetVersions();
});

function home(): TestCtx {
  const ctx = testCtx();
  mkdirSync(dirname(ctx.paths.codexConfig), { recursive: true });
  return ctx;
}

function codex(ctx: TestCtx): unknown {
  return Bun.TOML.parse(readFileSync(ctx.paths.codexConfig, 'utf8'));
}

// The server Claude Code was given, from its `claude mcp add-json codebase-memory '<json>' -s user`.
function claudeServer(ctx: TestCtx): unknown {
  const added = ctx.sh.ran.find((c) => c.startsWith('claude mcp add-json codebase-memory '));
  return added ? JSON.parse(/'(.*)'/.exec(added)?.[1] ?? '') : undefined;
}

const env = (ctx: TestCtx) => ({
  CBM_CACHE_DIR: join(ctx.env.home, '.cache', 'codebase-memory-mcp'),
  CBM_LOG_LEVEL: 'warn',
});

const REMOVED = ['claude mcp remove codebase-memory -s user', 'claude mcp remove repowise -s user'];

describe('the code index switch', () => {
  test('is on by default, and every agent gets the server at start, with the fewest tools', async () => {
    const ctx = home();
    writeFileSync(ctx.paths.codexConfig, 'model = "gpt"\n');
    expect(codeindex.on(ctx)).toBe(true);
    await codeindex.follow(ctx);
    const args = ['--tool-profile=scout'];
    expect(claudeServer(ctx)).toEqual({ type: 'stdio', command: ctx.env.codebaseMemory, args, env: env(ctx) });
    expect(dig(codex(ctx), 'mcp_servers', 'codebase-memory')).toEqual({
      command: ctx.env.codebaseMemory,
      args,
      env: env(ctx),
      enabled_tools: ['search_graph', 'trace_path', 'get_code_snippet', 'get_file_outline'],
      startup_timeout_sec: 30,
    });
    expect(dig(codex(ctx), 'model')).toBe('gpt');
  });

  test('only our job builds: no build at a chat start, no watcher, no graph UI, set in its home', async () => {
    const ctx = home();
    await codeindex.follow(ctx);
    const set = ctx.sh.execs.filter((e) => e.argv[1] === 'config');
    expect(set.map((e) => e.argv.slice(1))).toEqual([
      ['config', 'set', 'auto_index', 'false'],
      ['config', 'set', 'auto_watch', 'false'],
      ['config', 'set', 'watcher_enabled', 'false'],
      ['config', 'set', 'ui_enabled', 'false'],
    ]);
    expect(set[0]?.opts.env?.['CBM_CACHE_DIR']).toBe(env(ctx).CBM_CACHE_DIR);
  });

  test("the host agent's cache (agentctl's CBM_CACHE_DIR) goes to its settings, its builds and both CLIs", async () => {
    const cache = '/var/cache/agentlab/host-agent/codebase-memory-mcp';
    const fromEnv = agentEnv({ HOME: '/opt/homelab/hostagent/home', CBM_CACHE_DIR: cache });
    expect(fromEnv.codeIndexCache).toBe(cache);
    expect(agentEnv({ HOME: '/home/agent' }).codeIndexCache).toBe('/home/agent/.cache/codebase-memory-mcp');
    const ctx = testCtx({ codeIndexCache: cache });
    mkdirSync(dirname(ctx.paths.codexConfig), { recursive: true });
    await codeindex.follow(ctx);
    expect(codeindex.serverEnv(ctx)).toEqual({ CBM_CACHE_DIR: cache, CBM_LOG_LEVEL: 'warn' });
    const set = ctx.sh.execs.filter((e) => e.argv[1] === 'config');
    expect(set.map((e) => e.opts.env?.['CBM_CACHE_DIR'])).toEqual([cache, cache, cache, cache]);
    expect(dig(claudeServer(ctx), 'env', 'CBM_CACHE_DIR')).toBe(cache);
    expect(dig(codex(ctx), 'mcp_servers', 'codebase-memory', 'env', 'CBM_CACHE_DIR')).toBe(cache);
  });

  test('a project is named by its path, the way its tools take it', () => {
    expect(codeindex.projectName('/workspace/shop')).toBe('workspace-shop');
    expect(codeindex.projectName('/opt/homelab/src/agentlab')).toBe('opt-homelab-src-agentlab');
  });

  test("the page's switch turns it off: both servers go, the notes are rewritten, other settings stay", async () => {
    const ctx = home();
    await codemode.turn(ctx, true);
    await codeindex.follow(ctx);
    ctx.sh.ran = [];
    expect(await act(ctx, new SignIns(ctx), { action: 'code-index', on: false })).toBe('');
    expect(codeindex.on(ctx)).toBe(false);
    expect(codemode.on(ctx)).toBe(true);
    expect(dig(codex(ctx), 'mcp_servers', 'codebase-memory')).toBeUndefined();
    expect(dig(codex(ctx), 'mcp_servers', 'code')).toBeDefined();
    expect(ctx.sh.ran).toContain('claude mcp remove codebase-memory -s user');
    expect(claudeServer(ctx)).toBeUndefined();
    expect(ctx.sh.ran.some((c) => c.startsWith('agent-config notes '))).toBe(true);
    // and it stays off across restarts
    await codeindex.follow(ctx);
    expect(claudeServer(ctx)).toBeUndefined();
  });

  test('turning it on again registers it once, however often', async () => {
    const ctx = home();
    await codeindex.turn(ctx, false);
    await codeindex.turn(ctx, true);
    await codeindex.turn(ctx, true);
    await codeindex.follow(ctx);
    expect(readFileSync(ctx.paths.codexConfig, 'utf8').split('[mcp_servers.codebase-memory]')).toHaveLength(2);
    expect(codeindex.on(ctx)).toBe(true);
  });

  test('the server before it (repowise) goes from both CLIs, as does a table `codex mcp` left without our markers', async () => {
    const ctx = home();
    writeFileSync(
      ctx.paths.codexConfig,
      [
        '# BEGIN agent-code-index (managed by the Accounts page; edits are overwritten)',
        '[mcp_servers.repowise]',
        'command = "/usr/local/bin/repowise"',
        '# END agent-code-index',
        '',
        '[mcp_servers.codebase-memory]',
        'command = "old"',
        '',
        '[mcp_servers.linear]',
        'url = "x"',
        '',
      ].join('\n'),
    );
    await codeindex.follow(ctx);
    expect(dig(codex(ctx), 'mcp_servers', 'repowise')).toBeUndefined();
    expect(dig(codex(ctx), 'mcp_servers', 'codebase-memory', 'command')).toBe(ctx.env.codebaseMemory);
    expect(dig(codex(ctx), 'mcp_servers', 'linear', 'url')).toBe('x');
    expect(ctx.sh.ran).toContain('claude mcp remove repowise -s user');
  });

  test('Claude Code refusing the server is said', async () => {
    const ctx = home();
    ctx.sh.replies.set('claude mcp add-json', { code: 1, out: 'no' });
    expect(await codeindex.turn(ctx, true)).toContain('Claude Code did not take the code index');
  });

  test('the page shows the switch with its line', async () => {
    const ctx = home();
    expect((await page(ctx, new SignIns(ctx), [], () => 'ok')).codeIndex).toEqual({
      on: true,
      detail: 'Your T3 projects’ repositories get indexed in the background.',
      notIndexed: [],
    });
    await codeindex.turn(ctx, false);
    expect((await page(ctx, new SignIns(ctx), [], () => 'ok')).codeIndex.on).toBe(false);
  });

  test('a missing program is never registered, and one left from before is removed', async () => {
    const ctx = home();
    await codeindex.follow(ctx);
    expect(dig(codex(ctx), 'mcp_servers', 'codebase-memory')).toBeDefined();
    ctx.env.codebaseMemory = `${ctx.env.home}/not-installed/codebase-memory-mcp`;
    ctx.sh.ran = [];
    expect(await codeindex.register(ctx, true)).toContain('is not installed');
    expect(dig(codex(ctx), 'mcp_servers', 'codebase-memory')).toBeUndefined();
    expect(ctx.sh.ran).toEqual(REMOVED);
    const shown = (await page(ctx, new SignIns(ctx), [], () => 'ok')).codeIndex;
    expect(shown.detail).toBe('Indexing is paused');
    expect(shown.paused).toStartWith('The code index (codebase-memory-mcp) is not installed at ');
  });

  test('a program that does not start is never registered either, and is once it starts', async () => {
    const ctx = home();
    let works = false;
    ctx.sh.answer = (argv) =>
      argv[1] === '--version'
        ? works
          ? { code: 0, stdout: 'codebase-memory-mcp 0.12.1\n', stderr: '' }
          : { code: 1, stdout: '', stderr: 'Exec format error' }
        : undefined;
    const check = codeindex.followInstalled(ctx);
    await check();
    expect(await codeindex.register(ctx, true)).toContain('does not start');
    expect(claudeServer(ctx)).toBeUndefined();
    works = true;
    writeFileSync(ctx.env.codebaseMemory, '#!/bin/sh\necho "codebase-memory-mcp 0.12.1"\n'); // the reinstall
    expect(await codeindex.version(ctx)).toBe('0.12.1');
    await check();
    expect(dig(claudeServer(ctx), 'command')).toBe(ctx.env.codebaseMemory);
  });

  test('its settings failing to save keeps it unregistered, and says why', async () => {
    const ctx = home();
    ctx.sh.answer = (argv) => (argv[1] === 'config' ? { code: 1, stdout: '', stderr: 'disk full' } : undefined);
    expect(await codeindex.register(ctx, true)).toContain('config set auto_index failed: disk full');
    expect(claudeServer(ctx)).toBeUndefined();
  });

  test('installed after the app started (the host agent), the server is registered on the next check', async () => {
    const ctx = home();
    ctx.env.codebaseMemory = `${ctx.env.home}/later/codebase-memory-mcp`;
    await codeindex.follow(ctx);
    const check = codeindex.followInstalled(ctx);
    await check();
    expect(claudeServer(ctx)).toBeUndefined();
    mkdirSync(dirname(ctx.env.codebaseMemory), { recursive: true });
    writeFileSync(ctx.env.codebaseMemory, '');
    await check();
    expect(dig(claudeServer(ctx), 'command')).toBe(ctx.env.codebaseMemory);
    expect(dig(codex(ctx), 'mcp_servers', 'codebase-memory', 'command')).toBe(ctx.env.codebaseMemory);
    ctx.sh.ran = [];
    await check(); // nothing changed: nothing run
    expect(ctx.sh.ran).toEqual([]);
  });
});
