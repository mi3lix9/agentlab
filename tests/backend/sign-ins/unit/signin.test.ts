import { describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { check, loginChangedAt, SignIns, start, state } from '#backend/src/features/sign-ins/utils/signin.ts';
import { testCtx } from '#tests/support/accounts/agent.ts';

const GH_SCREEN = `! Opt in to expiring, auto-refreshing OAuth tokens: https://github.blog/changelog/2026-10-21-github-cli-opt-in-to-expiring-auto-refreshing-oauth-tokens/

! First copy your one-time code: AB12-CD34
Open this URL to continue in your web browser: https://github.com/login/device
`;
const EAS_SCREEN = `Open https://expo.dev/oauth/device?user_code=QLXX-VLNZ
Code: QLXX-VLNZ
You can resume with eas login --device --resume addc955f-4a30-4795-882b-ea74c2786712
`;

function onScreen(flow: string, screen: string) {
  const ctx = testCtx();
  const signIns = new SignIns(ctx);
  signIns.check = () => Promise.resolve({ signedIn: false, detail: '' });
  ctx.sessions.screens.set(flow, screen);
  return { ctx, signIns };
}

describe('sign-ins', () => {
  test("GitHub's link is the device page, not an announcement", async () => {
    const { ctx, signIns } = onScreen('github', GH_SCREEN);
    const st = await state(ctx, signIns, 'github');
    expect([st.url, st.code]).toEqual(['https://github.com/login/device', 'AB12-CD34']);
  });

  test('no link until gh prints the device page', async () => {
    const { ctx, signIns } = onScreen('github', GH_SCREEN.split('\n\n')[0] ?? '');
    expect((await state(ctx, signIns, 'github')).url).toBe('');
  });

  test('other flows take the first link', async () => {
    const { ctx, signIns } = onScreen('codex', 'Visit https://auth.openai.com/codex/device.\nCode: WXYZ-1234');
    expect((await state(ctx, signIns, 'codex')).url).toBe('https://auth.openai.com/codex/device');
  });

  test('Expo shows its device page and code', async () => {
    const { ctx, signIns } = onScreen('expo', EAS_SCREEN);
    const st = await state(ctx, signIns, 'expo');
    expect([st.url, st.code]).toEqual(['https://expo.dev/oauth/device?user_code=QLXX-VLNZ', 'QLXX-VLNZ']);
  });

  test('Expo is signed in as whoever eas says', async () => {
    const ctx = testCtx();
    ctx.sh.replies.set('eas whoami', { code: 0, out: 'sam' });
    expect(await check(ctx, 'expo')).toEqual({ signedIn: true, detail: 'sam' });
    ctx.sh.replies.set('eas whoami', { code: 1, out: 'Not logged in' });
    expect(await check(ctx, 'expo')).toEqual({ signedIn: false, detail: '' });
  });

  test("Codex's browser sign-in shows no device code, and its machine remembers how it started", async () => {
    const { ctx, signIns } = onScreen('codex', '');
    await start(ctx, 'codex', 'browser');
    expect(ctx.sessions.calls.at(-1)).toEqual(['start', 'codex', 'codex login']);
    ctx.sessions.screens.set('codex', 'Open https://auth.openai.com/oauth/authorize?x=1 ABCD-1234');
    const st = await state(ctx, signIns, 'codex');
    expect(st.code).toBe('');
    expect(ctx.logins.mode('codex')).toBe('browser');
    expect(ctx.logins.phase('codex')).toBe('running');
    ctx.sessions.screens.set('codex', 'done\n[login finished]');
    await state(ctx, signIns, 'codex');
    expect(ctx.logins.phase('codex')).toBe('finished');
  });

  test('the link stays while the session runs, after the screen moved on, and not into a new one', async () => {
    const { ctx, signIns } = onScreen('codex', 'Visit https://auth.openai.com/codex/device.\nCode: WXYZ-1234');
    await state(ctx, signIns, 'codex');
    ctx.sessions.screens.set('codex', 'Signed in\n[login finished]');
    expect((await state(ctx, signIns, 'codex')).url).toBe('https://auth.openai.com/codex/device');
    await start(ctx, 'codex');
    expect((await state(ctx, signIns, 'codex')).url).toBe('');
  });

  test("Claude's status names the account and its plan", async () => {
    const ctx = testCtx();
    const said = { authMethod: 'claude.ai', account: { email: 'me@example.com' }, subscriptionType: 'max' };
    ctx.sh.replies.set('claude auth status', { code: 0, out: JSON.stringify(said) });
    expect(await check(ctx, 'claude')).toEqual({ signedIn: true, detail: 'me@example.com · max' });
    ctx.sh.replies.set('claude auth status', { code: 1, out: JSON.stringify({ authMethod: 'none' }) });
    expect((await check(ctx, 'claude')).signedIn).toBe(false);
  });

  test('a cached status is answered at once and checked again in the background once stale', async () => {
    const ctx = testCtx();
    let now = 1000;
    ctx.now = () => now;
    const signIns = new SignIns(ctx);
    let checks = 0;
    signIns.check = () => {
      checks += 1;
      return Promise.resolve({ signedIn: true, detail: `check ${checks}` });
    };
    expect(await signIns.status('claude')).toEqual({ signedIn: true, detail: 'check 1' });
    expect(await signIns.status('claude')).toEqual({ signedIn: true, detail: 'check 1' });
    expect(checks).toBe(1);
    now += 61_000;
    expect((await signIns.status('claude')).detail).toBe('check 1');
    await Bun.sleep(5);
    expect((await signIns.status('claude')).detail).toBe('check 2');
  });

  test("the model login's newest write is when it last changed; none at all is 0", () => {
    const ctx = testCtx();
    try {
      expect(loginChangedAt(ctx)).toBe(0);
      for (const [file, at] of [
        [ctx.paths.claudeCredentials, 1_800_000_000],
        [ctx.paths.envFile, 1_700_000_000],
      ] as const) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, '{}');
        utimesSync(file, at, at);
      }
      expect(loginChangedAt(ctx)).toBe(1_800_000_000_000); // a new sign-in wrote Claude's credentials
    } finally {
      rmSync(ctx.env.home, { recursive: true, force: true });
    }
  });
});
