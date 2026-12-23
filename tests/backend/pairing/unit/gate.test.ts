// /_agentlab/t3/<id>: the view switch that lands the agent's owner on T3 signed in, paired on the way only when T3
// doesn't know the browser; never an admin into someone else's agent, never anywhere off the site.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Harness } from '#tests/backend/support/gate/harness.ts';

let g: Harness;
beforeEach(() => {
  g = new Harness();
});
afterEach(async () => {
  await g.close();
});

const BROWSER = { userAgent: 'Phone/1', forwardedFor: '203.0.113.7, 10.0.0.1' };
const CHAT = '/threads/env-1/chat-1';

describe('open T3 signed in, through the gate', () => {
  test('a browser T3 does not know is paired here and lands on the chat', async () => {
    const r = await g.page(`/_agentlab/t3/sara?next=${encodeURIComponent(CHAT)}`, { agent: 'gate', ...BROWSER });
    expect([r.status, r.header('location')]).toEqual([303, CHAT]);
    expect(r.cookies()).toEqual([
      'agentlab_view=sara; Path=/; HttpOnly; SameSite=Lax; Secure',
      't3_session_3773_x=s1; Path=/; HttpOnly',
    ]);
    expect(g.minted).toEqual(['sara http://agent-sara']);
    expect(g.redeemed).toEqual([
      {
        url: 'http://agent-sara:3773/api/auth/browser-session',
        credential: 'credential-1',
        userAgent: 'Phone/1',
        ip: '203.0.113.7',
      },
    ]);
    expect(r.header('location')).not.toContain('credential');
  });

  test('a browser already signed in goes straight there: no pairing', async () => {
    g.t3Sessions.add('t3_session_3773_x=kept');
    const r = await g.page(`/_agentlab/t3/sara?next=${encodeURIComponent(CHAT)}`, {
      agent: 'gate',
      cookie: 'CF_Authorization=a; t3_session_3773_x=kept',
      ...BROWSER,
    });
    expect([r.status, r.header('location')]).toEqual([303, CHAT]);
    expect(r.cookies()).toHaveLength(1); // the view switch's alone
    expect(g.minted).toEqual([]);
  });

  test("T3's home is T3, not the front door", async () => {
    expect((await g.page('/_agentlab/t3/sara', { agent: 'gate' })).header('location')).toBe('/?t3');
  });

  test('a T3 that does not answer is opened as it is', async () => {
    g.t3Down = true;
    const r = await g.page(`/_agentlab/t3/sara?next=${encodeURIComponent(CHAT)}`, { agent: 'gate' });
    expect([r.status, r.header('location')]).toEqual([303, CHAT]);
    expect(r.cookies()).toHaveLength(1);
  });

  test("an admin opening someone else's agent is refused by default, and nothing is minted", async () => {
    const r = await g.page('/_agentlab/t3/omar?next=/x', { user: 'admin@example.com', admin: '1', agent: 'gate' });
    expect([r.status, r.cookies()]).toEqual([403, []]);
    expect(g.minted).toEqual([]);
  });

  test("with auth.admin_open_agents an admin is switched to someone else's agent but never paired", async () => {
    const open = new Harness({ adminOpen: true });
    try {
      const r = await open.page('/_agentlab/t3/omar?next=/x', { user: 'admin@example.com', admin: '1', agent: 'gate' });
      expect([r.status, r.header('location')]).toEqual([303, '/x']);
      expect(r.cookies()).toEqual(['agentlab_view=omar; Path=/; HttpOnly; SameSite=Lax; Secure']);
      expect(open.minted).toEqual([]);
    } finally {
      await open.close();
    }
  });

  test("someone else's agent is refused, and nothing is minted", async () => {
    expect((await g.page('/_agentlab/t3/omar', { agent: 'gate' })).status).toBe(403);
    expect((await g.page('/_agentlab/t3/ghost', { agent: 'gate' })).status).toBe(403);
    expect(g.minted).toEqual([]);
  });

  test('it never leaves the site', async () => {
    const r = await g.page(`/_agentlab/t3/sara?next=${encodeURIComponent('//evil.example.com')}`, { agent: 'gate' });
    expect(r.header('location')).toBe('/?t3');
  });

  test('the plain view switch never pairs', async () => {
    await g.page('/_agentlab/view/sara?next=/x', { agent: 'gate' });
    expect(g.minted).toEqual([]);
  });
});
