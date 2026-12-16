import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { act } from '#backend/src/features/sign-ins/utils/actions.ts';
import * as pool from '#backend/src/features/sign-ins/utils/pool.ts';
import { SignIns } from '#backend/src/features/sign-ins/utils/signin.ts';
import { dig, testCtx } from '#tests/support/accounts/agent.ts';
import { REPO } from '#tests/support/repo.ts';

const CODEX = `cli_auth_credentials_store = "file"

# BEGIN agent-builtin (written by the container entrypoint on every start)
[mcp_servers.playwright]
command = "/usr/local/bin/browser-mcp-lazy"
# END agent-builtin
`;

describe('the account pool', () => {
  test('a provider is routed while it has an enabled account', () => {
    expect(
      pool.wanted([
        { provider: 'claude', disabled: false },
        { provider: 'codex', disabled: true },
      ]),
    ).toEqual({ claude: true, codex: false });
    expect(pool.wanted([])).toEqual({ claude: false, codex: false });
  });

  test("seeding keeps TeamClaude's own settings and accounts", () => {
    const { config, changed } = pool.seedConfig({
      proxy: { apiKey: 'tc-x', port: 9 },
      accounts: [{ name: 'a' }],
      quotaProbeSeconds: 0,
    });
    expect(changed).toBe(true);
    expect(config['proxy']).toEqual({ apiKey: 'tc-x', port: 3456, host: '127.0.0.1', cliproxyApi: 'read' });
    expect(config['quotaProbeSeconds']).toBe(0); // the owner's choice stays
    expect(config['poolQuotaHeaders']).toBe(true);
    expect(config['accounts']).toEqual([{ name: 'a' }]);
    expect(pool.seedConfig(config)).toEqual({ config, changed: false });
  });

  test('a config without a key gets one for T3, made once', () => {
    const { config, changed } = pool.seedConfig({ proxy: {}, accounts: [] });
    const key = String((config['proxy'] as Record<string, unknown>)['apiKey']);
    expect(changed).toBe(true);
    expect(key.startsWith('tc-')).toBe(true);
    expect(key.length).toBeGreaterThan(20);
    expect(pool.seedConfig(config)).toEqual({ config, changed: false });
  });

  test('Claude is pointed at the pool and back', () => {
    const on = pool.claudeSettings({ model: 'opus' }, true);
    expect(on).toEqual({ model: 'opus', env: { ANTHROPIC_BASE_URL: pool.URL } });
    expect(pool.claudeSettings(on, true)).toBeUndefined();
    expect(pool.claudeSettings(on, false)).toEqual({ model: 'opus' });
  });

  test('Claude keeps a base URL the owner set', () => {
    const mine = { env: { ANTHROPIC_BASE_URL: 'https://gateway.example' } };
    expect(pool.claudeSettings(mine, true)).toBeUndefined();
    expect(pool.claudeSettings(mine, false)).toBeUndefined();
  });

  test('Codex gets a provider and loses it again', () => {
    const on = pool.codexConfig(CODEX, true) ?? '';
    const parsed = Bun.TOML.parse(on);
    expect(dig(parsed, 'model_provider')).toBe(pool.PROVIDER);
    expect(dig(parsed, 'model_providers', pool.PROVIDER, 'base_url')).toBe(`${pool.URL}/backend-api/codex`);
    expect(dig(parsed, 'mcp_servers', 'playwright', 'command')).toBe('/usr/local/bin/browser-mcp-lazy');
    expect(pool.codexConfig(on, true)).toBeUndefined();
    const off = pool.codexConfig(on, false) ?? '';
    expect(Bun.TOML.parse(off)).toEqual(Bun.TOML.parse(CODEX));
    expect(pool.codexConfig(off, false)).toBeUndefined();
  });

  test('Codex keeps a provider the owner chose', () => {
    expect(pool.codexConfig(`model_provider = "azure"\n${CODEX}`, true)).toBeUndefined();
  });

  test('T3 shows the pool as a usage source only while it runs', () => {
    const on = pool.t3Settings({ defaultRuntimeMode: 'auto' }, true, 'tc-x') ?? {};
    const src = (on['usageLimitSources'] as Record<string, Record<string, unknown>>)[pool.T3_SOURCE];
    expect([src?.['kind'], src?.['url'], src?.['managementKey']]).toEqual(['cliproxy', pool.URL, 'tc-x']);
    expect(pool.t3Settings(on, true, 'tc-x')).toBeUndefined();
    expect(pool.t3Settings(on, false)).toEqual({ defaultRuntimeMode: 'auto', usageLimitSources: {} });
  });

  test('a key T3 moved to its secret store is not written again', () => {
    const on = pool.t3Settings({}, true, 'tc-x') ?? {};
    const source = dig(on, 'usageLimitSources', pool.T3_SOURCE) as Record<string, unknown>;
    source['managementKey'] = '••••••'; // what T3 leaves in settings.json
    expect(pool.t3Settings(on, true, 'tc-x', 'tc-x')).toBeUndefined();
    const rotated = pool.t3Settings(on, true, 'tc-new', 'tc-x') ?? {};
    expect(
      (rotated['usageLimitSources'] as Record<string, Record<string, unknown>>)[pool.T3_SOURCE]?.['managementKey'],
    ).toBe('tc-new');
  });

  test("T3's secret file is named after the source", () => {
    const ctx = testCtx();
    mkdirSync(ctx.paths.t3Secrets, { recursive: true });
    writeFileSync(join(ctx.paths.t3Secrets, 'usage-limit-source-YWdlbnRsYWItcG9vbA.bin'), 'tc-x');
    expect(pool.t3StoredKey(ctx.paths.t3Secrets)).toBe('tc-x');
  });

  test('rows carry quota and problems', () => {
    const current = { anthropic: 'me@x' };
    const rows = [
      {
        name: 'me@x',
        type: 'oauth',
        provider: 'anthropic',
        status: 'active',
        quota: { unified5h: 0.42, unified5hReset: 1_800_000_000_000, unified7d: 0.1 },
      },
      { name: 'old@x', type: 'oauth', provider: 'anthropic', status: 'error', errorReason: { detail: 'gone' } },
    ].map((a) => pool.row(a, current));
    expect(rows[0]?.provider).toBe('claude');
    expect(rows[0]?.current).toBe(true);
    expect(rows[0]?.windows[0]).toEqual({ label: '5 hours', used: 42, resetsAt: 1_800_000_000_000 });
    expect(rows[0]?.windows[1]?.resetsAt).toBeNull();
    expect([rows[1]?.current, rows[1]?.problem, rows[1]?.windows]).toEqual([false, 'gone', []]);
  });

  test('Claude is free again at the first reset once every pooled account rests at its limit', () => {
    const now = 1_800_000_000_000;
    const account = (name: string, week: number, reset: number, unavailable = 'quota') =>
      pool.row(
        {
          name,
          type: 'oauth',
          provider: 'anthropic',
          status: 'active',
          unavailable,
          quota: { unified5h: 0.1, unified5hReset: now + 60_000, unified7d: week, unified7dReset: reset },
        },
        {},
      );
    const out = [account('a@x', 1, now + 7_200_000), account('b@x', 1, now + 3_600_000)];
    expect(pool.claudeFreeAt(out, now)).toBe(now + 3_600_000);
    expect(pool.claudeFreeAt([...out, account('c@x', 0.2, now + 9_000_000, '')], now)).toBeUndefined(); // c can serve
    expect(pool.claudeFreeAt([account('d@x', 0.5, now + 3_600_000)], now)).toBe(now + 60_000); // resting, but no window says when
    expect(pool.claudeFreeAt([], now)).toBeUndefined();
  });

  test("a sync leaves an unreadable Claude settings file alone, and T3's settings while T3 is not there", async () => {
    const ctx = testCtx();
    mkdirSync(dirname(ctx.paths.claudeSettings), { recursive: true });
    mkdirSync(dirname(ctx.paths.teamclaude), { recursive: true });
    writeFileSync(ctx.paths.teamclaude, JSON.stringify({ accounts: [{ name: 'a', type: 'oauth' }] }));
    writeFileSync(ctx.paths.claudeSettings, '{broken');
    await pool.sync(ctx);
    expect(readFileSync(ctx.paths.claudeSettings, 'utf8')).toBe('{broken');
    expect(existsSync(ctx.paths.codexConfig)).toBe(false); // no Codex account: nothing to route
    expect(dig(JSON.parse(readFileSync(ctx.paths.teamclaude, 'utf8')), 'proxy', 'port')).toBe(3456);
    expect(existsSync(dirname(ctx.paths.t3Settings))).toBe(false); // T3 not installed (no userdata folder)
    expect(ctx.sh.execs.map((e) => e.argv.slice(-2))).toEqual([
      ['status', 'pool'],
      ['start', 'pool'],
    ]);
  });

  test("the pool's files keep their format and leave nothing half-written behind", async () => {
    const ctx = testCtx();
    await pool.sync(ctx);
    const text = readFileSync(ctx.paths.teamclaude, 'utf8');
    expect(text.startsWith('{\n  "')).toBe(true);
    expect(text.endsWith('}\n')).toBe(true);
    expect(readdirSync(dirname(ctx.paths.teamclaude))).toEqual(['teamclaude.json']);
  });

  test('every TeamClaude call goes through the wrapper', () => {
    expect(Object.values(pool.FLOWS).every((f) => f.login.startsWith('agent-teamclaude '))).toBe(true);
    expect(
      readFileSync(join(REPO, 'apps', 'backend', 'src', 'features', 'sign-ins', 'utils', 'pool.ts'), 'utf8'),
    ).not.toContain('`teamclaude ');
  });

  test("the hub's shared sign-in steps reach the pool's sign-in", async () => {
    const ctx = testCtx();
    const signIns = new SignIns(ctx);
    expect(await act(ctx, signIns, { action: 'send', p: 'pool-claude', text: 'abc#xyz' })).toBe('');
    expect(await act(ctx, signIns, { action: 'key', p: 'pool-codex', key: 'Enter' })).toBe('');
    expect(await act(ctx, signIns, { action: 'stop', p: 'pool-claude' })).toBe('');
    expect(ctx.sessions.calls).toEqual([
      ['type', 'pool-claude', 'abc#xyz'],
      ['stop', 'pool-claude'],
    ]);
    expect(ctx.sh.execs[0]?.argv).toEqual(['tmux', 'send-keys', '-t', 'login-pool-codex', 'Enter']);
  });

  test('an account action names an account the pool has', async () => {
    const ctx = testCtx();
    mkdirSync(dirname(ctx.paths.teamclaude), { recursive: true });
    writeFileSync(ctx.paths.teamclaude, JSON.stringify({ accounts: [{ name: 'me@x', type: 'oauth' }] }));
    const signIns = new SignIns(ctx);
    expect(act(ctx, signIns, { action: 'pool-remove', p: 'nobody' })).rejects.toThrow('Unknown account.');
    expect(await act(ctx, signIns, { action: 'pool-first', p: 'me@x' })).toBe('');
    expect(ctx.sh.ran).toEqual(["agent-teamclaude priority 'me@x' --first"]);
  });
});
