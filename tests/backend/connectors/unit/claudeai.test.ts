import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import * as claudeai from '#backend/src/features/connectors/utils/claudeai.ts';
import { act } from '#backend/src/features/sign-ins/utils/actions.ts';
import { SignIns } from '#backend/src/features/sign-ins/utils/signin.ts';
import { page } from '#backend/src/features/sign-ins/utils/page.ts';
import { testCtx, type TestCtx } from '#tests/support/accounts/agent.ts';

const { VAR, OFF } = claudeai;

function settingsOf(ctx: TestCtx): unknown {
  return JSON.parse(readFileSync(ctx.paths.claudeSettings, 'utf8'));
}

function seed(ctx: TestCtx, text: string): void {
  mkdirSync(dirname(ctx.paths.claudeSettings), { recursive: true });
  writeFileSync(ctx.paths.claudeSettings, text);
}

describe('the settings edit', () => {
  test('off adds our key, and nothing more once it is there', () => {
    const off = claudeai.claudeSettings({ model: 'opus' }, false);
    expect(off).toEqual({ model: 'opus', env: { [VAR]: OFF } });
    expect(claudeai.claudeSettings(off, false)).toBeUndefined();
  });

  test('on removes only our key, and the env block when it was the last', () => {
    expect(claudeai.claudeSettings({ model: 'opus', env: { [VAR]: OFF } }, true)).toEqual({ model: 'opus' });
    expect(claudeai.claudeSettings({ env: { [VAR]: OFF, OTHER: '1' } }, true)).toEqual({ env: { OTHER: '1' } });
    expect(claudeai.claudeSettings({ model: 'opus' }, true)).toBeUndefined();
  });

  test("the owner's other env keys stay", () => {
    const mine = { env: { ANTHROPIC_BASE_URL: 'https://gateway.example', DEBUG: '1' }, permissions: { allow: [] } };
    const off = claudeai.claudeSettings(mine, false);
    expect(off).toEqual({ ...mine, env: { ...mine.env, [VAR]: OFF } });
    expect(claudeai.claudeSettings(off, true)).toEqual(mine);
  });

  test('a value the owner set themselves is left alone, either way', () => {
    const mine = { env: { [VAR]: 'true' } };
    expect(claudeai.claudeSettings(mine, false)).toBeUndefined();
    expect(claudeai.claudeSettings(mine, true)).toBeUndefined();
  });

  test('settings that are not an object, or an env that is not, are replaced by ours', () => {
    expect(claudeai.claudeSettings(undefined, false)).toEqual({ env: { [VAR]: OFF } });
    expect(claudeai.claudeSettings({ env: 'x' }, false)).toEqual({ env: { [VAR]: OFF } });
  });
});

describe('the Claude.ai connectors switch', () => {
  test('is off by default, and a new agent is off from its first start (no file yet)', () => {
    const ctx = testCtx();
    expect(claudeai.on(ctx)).toBe(false);
    expect(existsSync(ctx.paths.claudeSettings)).toBe(false);
    expect(claudeai.apply(ctx)).toBe('');
    expect(settingsOf(ctx)).toEqual({ env: { [VAR]: OFF } });
  });

  test("turning it on removes our key and keeps the owner's settings; off puts it back", () => {
    const ctx = testCtx();
    seed(ctx, JSON.stringify({ model: 'opus', env: { DEBUG: '1' } }));
    claudeai.apply(ctx);
    expect(settingsOf(ctx)).toEqual({ model: 'opus', env: { DEBUG: '1', [VAR]: OFF } });
    expect(claudeai.turn(ctx, true)).toBe('');
    expect(claudeai.on(ctx)).toBe(true);
    expect(settingsOf(ctx)).toEqual({ model: 'opus', env: { DEBUG: '1' } });
    expect(claudeai.turn(ctx, false)).toBe('');
    expect(claudeai.on(ctx)).toBe(false);
    expect(settingsOf(ctx)).toEqual({ model: 'opus', env: { DEBUG: '1', [VAR]: OFF } });
  });

  test('a value the owner set is kept at start and through both switches', () => {
    const ctx = testCtx();
    seed(ctx, JSON.stringify({ env: { [VAR]: 'true' } }));
    claudeai.apply(ctx);
    claudeai.turn(ctx, false);
    claudeai.turn(ctx, true);
    expect(settingsOf(ctx)).toEqual({ env: { [VAR]: 'true' } });
  });

  test('an unreadable settings file is left alone and says so', () => {
    const ctx = testCtx();
    seed(ctx, '{broken');
    expect(claudeai.turn(ctx, false)).toContain('not valid JSON');
    expect(readFileSync(ctx.paths.claudeSettings, 'utf8')).toBe('{broken');
    expect(claudeai.on(ctx)).toBe(false);
  });

  test('round-trips through the page, its button and the setting', async () => {
    const ctx = testCtx();
    const signIns = new SignIns(ctx);
    const read = async () => (await page(ctx, signIns, [], () => 'ok')).claudeaiConnectors;
    expect(await read()).toBe(false);
    expect(await act(ctx, signIns, { action: 'claudeai-connectors', on: true })).toBe('');
    expect(await read()).toBe(true);
    expect(JSON.parse(readFileSync(ctx.paths.settings, 'utf8'))).toMatchObject({ claudeai_connectors: true });
    expect(existsSync(ctx.paths.claudeSettings)).toBe(false); // nothing of ours to take out of a file that is not there
    expect(await act(ctx, signIns, { action: 'claudeai-connectors', on: false })).toBe('');
    expect(await read()).toBe(false);
    expect(settingsOf(ctx)).toEqual({ env: { [VAR]: OFF } });
  });
});
