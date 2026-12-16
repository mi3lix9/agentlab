// "Open T3" (GET /api/agents/<id>/t3): the owner lands on the chat signed in, paired on the way only when T3 doesn't
// know the browser; nobody else is ever paired; another site can't start it; and which agents have a T3 app paired.
import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { editCluster, get, proved, testHub, useMode, type TestHub } from '#tests/backend/support/hub/harness.ts';

const SARA = proved('sara@example.com');
const ADMIN = proved('admin@example.com', '1', 'admin');
const AT_HOME = { host: 'homebox:7190', 'user-agent': 'Phone/1', 'x-forwarded-for': '203.0.113.7' };
const CHAT = '/threads/env-sara/chat-1';
const COOKIE = 't3_session_3773_sara';

let t: TestHub;
beforeEach(() => {
  t = testHub();
  useMode(t, 'cloudflare-access');
});

function publishT3(agent: string, port: number): void {
  editCluster(t, (conf) => {
    for (const a of conf['agents'] as { id: string; publish: Record<string, number> }[])
      if (a.id === agent) a.publish = { t3: port };
  });
}

function open(agent: string, to: string, headers: Record<string, string>) {
  return get(t, `/api/agents/${agent}/t3?to=${encodeURIComponent(to)}`, { ...AT_HOME, ...headers });
}

const cookies = (h: Record<string, unknown>) => [h['set-cookie'] ?? []].flat().map(String);

describe('open T3 signed in, on a published T3 port', () => {
  beforeEach(() => {
    publishT3('sara', 7101);
  });

  test('a browser T3 does not know is paired on the way and lands on the chat', async () => {
    const r = await open('sara', CHAT, SARA);
    expect(r.status).toBe(302);
    expect(r.headers['location']).toBe(`http://homebox:7101${CHAT}`);
    expect(cookies(r.headers)).toEqual([`${COOKIE}=s1; Path=/; HttpOnly; SameSite=Lax`]);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    // one browser pairing, made and redeemed by the agent's Accounts app as this browser
    expect(t.up.t3Redeemed).toEqual([
      { agent: 'sara', credential: 'example-browser', userAgent: 'Phone/1', ip: '203.0.113.7' },
    ]);
    // the credential went nowhere but T3: not in the redirect, not in the body
    expect(String(r.headers['location'])).not.toContain('example-browser');
    expect(r.body).not.toContain('example-browser');
  });

  test('a browser already paired opens the chat directly: no new pairing', async () => {
    t.up.t3Sessions.add(`${COOKIE}=kept`);
    const r = await open('sara', CHAT, { ...SARA, cookie: `agentlab_view=sara; ${COOKIE}=kept` });
    expect(r.status).toBe(302);
    expect(r.headers['location']).toBe(`http://homebox:7101${CHAT}`);
    expect(cookies(r.headers)).toEqual([]);
    expect(t.up.t3Redeemed).toEqual([]);
  });

  test('an expired session is paired again', async () => {
    const r = await open('sara', CHAT, { ...SARA, cookie: `${COOKIE}=gone` });
    expect(cookies(r.headers)).toHaveLength(1);
    expect(t.up.t3Redeemed).toHaveLength(1);
  });

  test('a T3 that does not answer is opened as it is, its own pairing page asking', async () => {
    t.up.down.add('t3:sara');
    const r = await open('sara', CHAT, SARA);
    expect(r.status).toBe(302);
    expect(r.headers['location']).toBe(`http://homebox:7101${CHAT}`);
    expect(cookies(r.headers)).toEqual([]);
  });

  test("an admin opening another person's agent is never paired into it", async () => {
    const r = await open('sara', CHAT, ADMIN);
    expect(r.status).toBe(302);
    expect(r.headers['location']).toBe(`http://homebox:7101${CHAT}`);
    expect(cookies(r.headers)).toEqual([]);
    expect(t.up.pairBodies).toEqual([]);
  });

  test("someone else's agent is refused", async () => {
    publishT3('admin', 7102);
    const r = await open('admin', '/', SARA);
    expect(r.status).toBe(403);
    expect(t.up.pairBodies).toEqual([]);
  });

  test('another site cannot pair this browser', async () => {
    const r = await open('sara', CHAT, { ...SARA, 'sec-fetch-site': 'cross-site' });
    expect(r.status).toBe(403);
    expect(t.up.pairBodies).toEqual([]);
    expect((await open('sara', CHAT, { ...SARA, 'sec-fetch-site': 'same-origin' })).status).toBe(302);
  });

  test('it only ever goes to a path on T3', async () => {
    for (const to of ['//evil.example.com/x', 'https://evil.example.com', '/\\evil.example.com', 'x'])
      expect((await open('sara', to, SARA)).headers['location']).toBe('http://homebox:7101/');
  });
});

describe('open T3 signed in, on the cluster domain', () => {
  test('the gate pairs it there: the hub sends the browser to it', async () => {
    const r = await open('sara', CHAT, SARA);
    expect(r.status).toBe(302);
    expect(r.headers['location']).toBe(`https://agents.example.com/_agentlab/t3/sara?next=${encodeURIComponent(CHAT)}`);
    expect(cookies(r.headers)).toEqual([]);
    expect(t.up.pairBodies).toEqual([]);
  });

  test('an admin is sent through the plain view switch', async () => {
    const r = await open('sara', '/', ADMIN);
    expect(r.headers['location']).toBe('https://agents.example.com/_agentlab/view/sara?next=/');
  });

  test('an unknown agent is not found', async () => {
    expect((await open('nobody', '/', SARA)).status).toBe(404);
  });
});

describe('the T3 apps paired to the viewer’s agents', () => {
  test('per agent with a known environment: a phone app, a desktop app; others’ agents never', async () => {
    for (const agent of ['sara', 'lab', 'admin']) {
      const dir = join(t.root, 'agents', agent, 'home', '.t3', 'userdata');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'environment-id'), `env-${agent}`);
    }
    const device = { label: '', ip: '', userAgent: '', created: '', lastSeen: '', expires: '', connected: false };
    t.up.devices['sara'] = [
      { ...device, id: 'p', app: 'phone' },
      { ...device, id: 'b', app: '' },
    ];
    t.up.devices['lab'] = [{ ...device, id: 'd', app: 'desktop' }];
    const r = await get(t, '/api/t3-apps', SARA);
    expect(r.json).toEqual({
      agents: [
        { agent: 'sara', environment: 'env-sara', phone: true, desktop: false },
        { agent: 'lab', environment: 'env-lab', phone: false, desktop: true },
      ],
    });
  });
});
