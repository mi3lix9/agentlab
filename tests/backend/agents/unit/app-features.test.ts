import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { Effect, Layer } from 'effect';
import { AgentSettingsService } from '#backend/src/features/agent-settings/index.ts';
import { appFeaturesOf } from '#tests/support/accounts/layers.ts';
import { AgentCtx } from '#backend/src/core/agent-ctx.ts';
import { testCtx, type TestCtx } from '#tests/support/accounts/agent.ts';

const made: TestCtx[] = [];
function agent() {
  const ctx = testCtx();
  made.push(ctx);
  for (const check of ['claude auth status', 'codex login status', 'gh api user', 'eas whoami'])
    ctx.sh.replies.set(check, { code: 1, out: '' });
  return { ctx, app: appFeaturesOf(ctx) };
}

afterEach(() => {
  for (const ctx of made.splice(0)) rmSync(ctx.env.home, { recursive: true, force: true });
});

describe('the agent-settings, sign-ins, connectors and code-index services', () => {
  test('the settings service keeps what the env routes set, and refuses a key it may not', async () => {
    const { ctx } = agent();
    const run = Effect.gen(function* run() {
      const settings = yield* AgentSettingsService;
      const refused = yield* settings.set('PATH', 'x');
      const kept = yield* settings.set('API_TOKEN', 'abc');
      return { refused, kept, value: yield* settings.value('API_TOKEN'), masked: yield* settings.masked };
    }).pipe(Effect.provide(AgentSettingsService.layer.pipe(Layer.provide(Layer.succeed(AgentCtx, ctx)))));
    const done = await Effect.runPromise(run);
    expect([done.refused.ok, done.refused.count]).toEqual([false, 0]);
    expect(done.kept).toEqual({ ok: true, errors: [], count: 1 });
    expect(done.value).toBe('abc');
    expect(done.masked).toEqual({ API_TOKEN: { masked: '•••', length: 3 } });
    expect(existsSync(ctx.paths.envFile)).toBe(true);
  });

  test('a sign-in that is not there is a NoSuchSignIn, a flow of the agent is its state', async () => {
    const { app } = agent();
    const missing = await Effect.runPromise(
      app.signIns.stateOf('nothing').pipe(Effect.match({ onFailure: (e) => e._tag, onSuccess: () => 'found' })),
    );
    expect(missing).toBe('NoSuchSignIn');
    const claude = await Effect.runPromise(app.signIns.flow('claude'));
    expect(claude).toMatchObject({ key: 'claude', name: 'Claude', signedIn: false });
  });

  test('onboarding cannot finish before one AI sign-in, and the sign-ins cache is one instance', async () => {
    const { app } = agent();
    expect(await Effect.runPromise(app.signIns.finishOnboarding)).toBe('Sign in to Claude Code or Codex first.');
    expect((await Effect.runPromise(app.signIns.onboarding)).done).toBe(false);
    expect(app.signIns.signIns).toBe(app.signIns.signIns);
  });

  test('code mode and the code index start from their settings', async () => {
    const { app } = agent();
    expect(await Effect.runPromise(app.connectors.codeMode.on)).toBe(false);
    expect(await Effect.runPromise(app.connectors.claudeaiConnectors.on)).toBe(false);
    expect(await Effect.runPromise(app.connectors.added)).toEqual([]);
    expect(await Effect.runPromise(app.codeIndex.on)).toBe(true);
    expect((await Effect.runPromise(app.codeIndex.status)).on).toBe(true);
  });
});
