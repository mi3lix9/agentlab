import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { Effect } from 'effect';
import * as connectors from '#backend/src/features/connectors/utils/connectors.ts';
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

  test('a connector button puts the connector on the keeper’s schedule or off it; another button leaves it alone', async () => {
    const { ctx, app } = agent();
    mkdirSync(dirname(ctx.paths.codexConfig), { recursive: true });
    await connectors.addShared(ctx, 'axiom', connectors.CATALOG['axiom']?.url ?? '');
    const sync = spyOn(app.signin.keeper, 'sync').mockResolvedValue(undefined);
    await Effect.runPromise(app.signIns.act({ action: 'code-mode', on: true }));
    expect(sync).not.toHaveBeenCalled();
    await Effect.runPromise(app.signIns.act({ action: 'mcp-remove', p: 'axiom' }));
    expect(sync).toHaveBeenCalledTimes(1);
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
