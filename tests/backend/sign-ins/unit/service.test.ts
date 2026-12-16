import { afterEach, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { Effect } from 'effect';
import { appFeaturesOf } from '#tests/support/accounts/layers.ts';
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

describe('the sign-ins service: the Accounts page and its buttons', () => {
  test('the page shows the sign-ins, the connectors and the code index of the agent', async () => {
    const { app } = agent();
    const page = await Effect.runPromise(app.signIns.page);
    expect(page.ai.map((flow) => [flow.key, flow.signedIn])).toEqual([
      ['claude', false],
      ['codex', false],
    ]);
    expect(page.codeIndex.on).toBe(true);
    expect(Array.isArray(page.connectors)).toBe(true);
  });

  test('a button of the page does its work, and one it does not have is an UnknownAction', async () => {
    const { app } = agent();
    expect(await Effect.runPromise(app.signIns.act({ action: 'code-mode', on: true }))).toBe('');
    expect(await Effect.runPromise(app.connectors.codeMode.on)).toBe(true);
    const refused = await Effect.runPromise(
      app.signIns
        .act({ action: 'start', p: 'nothing' })
        .pipe(Effect.match({ onFailure: (e) => e, onSuccess: () => null })),
    );
    expect(refused?._tag).toBe('UnknownAction');
    expect(refused?.message).toBe('Unknown sign-in.');
  });
});
