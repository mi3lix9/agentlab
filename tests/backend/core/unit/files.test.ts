// What the Accounts app writes keeps the Python app's bytes (the files outlive the conversion), and a secret is never
// readable by others.
import { describe, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as connectors from '#backend/src/features/connectors/utils/connectors.ts';
import * as envfile from '#backend/src/features/agent-settings/utils/envfile.ts';
import { writeText } from '#backend/src/core/files.ts';
import * as pool from '#backend/src/features/sign-ins/utils/pool.ts';
import { testCtx } from '#tests/support/accounts/agent.ts';

describe('files', () => {
  test('connectors are kept private and indented as before', () => {
    const ctx = testCtx();
    const store = { linear: { url: 'https://mcp.linear.app/mcp', header: 'Bearer é' } };
    connectors.save(ctx, store);
    expect(readFileSync(ctx.paths.mcpStore, 'utf8')).toBe(JSON.stringify(store, null, 1));
    expect(statSync(ctx.paths.mcpStore).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(ctx.paths.mcpStore))).toEqual(['mcp.json']);
    expect(connectors.load(ctx)).toEqual(store);
  });

  test('the env file is private and in its format', () => {
    const ctx = testCtx();
    envfile.save(ctx.paths.envFile, { B: "it's", A: '1' });
    expect(readFileSync(ctx.paths.envFile, 'utf8')).toBe(
      '# Managed by the Accounts page. One variable per line; values are single-quoted.\n' +
        "export A='1'\nexport B='it'\\''s'\n",
    );
    expect(statSync(ctx.paths.envFile).mode & 0o777).toBe(0o600);
  });

  test("a tool's private file stays private when we rewrite it, and a variable may be named __proto__", async () => {
    const ctx = testCtx();
    mkdirSync(dirname(ctx.paths.teamclaude), { recursive: true });
    writeFileSync(ctx.paths.teamclaude, '{"accounts": [{"name": "a", "token": "sk-secret"}]}', { mode: 0o600 });
    mkdirSync(dirname(ctx.paths.codexConfig), { recursive: true });
    writeFileSync(ctx.paths.codexConfig, 'model = "o4"\n', { mode: 0o600 });
    await pool.sync(ctx);
    connectors.save(ctx, { github: { url: connectors.GITHUB_MCP, header: 'Bearer ghp_x' } });
    expect(statSync(ctx.paths.teamclaude).mode & 0o777).toBe(0o600);
    expect(statSync(ctx.paths.codexConfig).mode & 0o777).toBe(0o600);
    expect(readFileSync(ctx.paths.codexConfig, 'utf8')).toContain('Bearer ghp_x');
    writeText(join(ctx.paths.config, 'new.json'), '{}');
    expect(statSync(join(ctx.paths.config, 'new.json')).mode & 0o777).toBe(0o644);

    envfile.set(ctx.paths.envFile, '__proto__', 'kept');
    expect(Object.getOwnPropertyDescriptor(envfile.load(ctx.paths.envFile), '__proto__')?.value).toBe('kept');
  });
});
