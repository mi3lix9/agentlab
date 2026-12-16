// The hub's side of Docket (hub/tests/test_docket.py, now that Docket is its own service; the board itself is tested
// there): requests pass through with the gate's proof and nothing else, Home's rows come from Docket's counts for the
// viewer alone, and Docket's notices become pushes that never carry an issue's text.
import { beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { createECDH } from 'node:crypto';
import { overview } from '#backend/src/features/overview/index.ts';
import { b64 } from '#backend/src/features/push/index.ts';
import { DOCKET_PUBLISHED_HOST } from '#tests/backend/support/hub/fake.ts';
import { get, proved, testHub, useMode, viewAs, type TestHub } from '#tests/backend/support/hub/harness.ts';

type Json = Record<string, unknown>;

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

function subscription(): { endpoint: string; keys: { p256dh: string; auth: string } } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint: 'https://push.example.com/send/d',
    keys: { p256dh: b64(ecdh.getPublicKey()), auth: b64(Buffer.alloc(16, 1)) },
  };
}

describe('forwarding', () => {
  test("a request reaches Docket with the gate's proof and only that", async () => {
    const sara = proved('sara@example.com');
    const headers = { ...sara, cookie: 'session=x', 'x-forwarded-for': '203.0.113.7' };
    const r = await get(t, '/api/docket/boards?mine=1', headers);
    expect(r.json).toEqual({ echo: { method: 'GET', url: '/api/docket/boards?mine=1' } });
    const asked = t.up.docketAsked.at(-1);
    expect(asked?.headers['x-agentlab-user']).toBe('sara@example.com');
    expect(asked?.headers['x-agentlab-proof']).toBe(sara['x-agentlab-proof']);
    expect(asked?.headers['cookie']).toBeUndefined();
    expect(asked?.headers['x-forwarded-for']).toBeUndefined();
  });

  test('a POST carries its body, and one from another site is refused', async () => {
    const body = { title: 'Ship it' };
    const sent = await t.app.inject({
      method: 'POST',
      url: '/api/docket/issues',
      headers: { host: 'hub.example.com', 'content-type': 'application/json', ...proved() },
      payload: JSON.stringify(body),
    });
    expect(sent.statusCode).toBe(200);
    expect(JSON.parse(t.up.docketAsked.at(-1)?.body ?? '{}')).toEqual(body);
    const cross = await t.app.inject({
      method: 'POST',
      url: '/api/docket/issues',
      headers: {
        host: 'hub.example.com',
        origin: 'https://evil.example',
        'content-type': 'application/json',
        ...proved(),
      },
      payload: JSON.stringify(body),
    });
    expect(cross.statusCode).toBe(403);
    const crossDelete = await t.app.inject({
      method: 'DELETE',
      url: '/api/docket/issues/ENG-12',
      headers: { host: 'hub.example.com', origin: 'https://evil.example', ...proved() },
    });
    expect(crossDelete.statusCode).toBe(403);
    expect(t.up.docketAsked).toHaveLength(1);
  });

  test("a board's version passes both ways: the browser keeps it and a same version is a 304 with no body", async () => {
    const first = await get(t, '/api/docket/board?board=ENG', proved());
    expect([first.status, first.headers['etag'], first.headers['cache-control']]).toEqual([
      200,
      'W/"v1"',
      'private, no-cache',
    ]);
    const again = await get(t, '/api/docket/board?board=ENG', { ...proved(), 'if-none-match': 'W/"v1"' });
    expect([again.status, again.body, again.headers['etag']]).toEqual([304, '', 'W/"v1"']);
    expect(t.up.docketAsked.at(-1)?.headers['if-none-match']).toBe('W/"v1"');
    const other = await get(t, '/api/docket/boards', proved()); // an answer with no version is never kept
    expect([other.headers['etag'], other.headers['cache-control']]).toEqual([undefined, 'no-store']);
  });

  test('an upload reaches Docket as bytes with its type, and a file comes back with how Docket says to show it', async () => {
    const file = Buffer.alloc(5 * 1024 * 1024, 1); // above the hub's 4 MB for everything else
    const sent = await t.app.inject({
      method: 'POST',
      url: '/api/docket/upload?board=ENG&name=a.png',
      headers: { host: 'hub.example.com', 'content-type': 'application/octet-stream', ...proved() },
      payload: file,
    });
    expect([sent.statusCode, sent.json<Json>()]).toEqual([
      200,
      { type: 'application/octet-stream', size: file.length },
    ]);
    const r = await t.app.inject({ method: 'GET', url: '/api/docket/attachment?id=x', headers: proved() });
    expect(r.statusCode).toBe(200);
    expect([...r.rawPayload]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(r.headers['content-type']).toBe('image/png');
    expect(r.headers['content-disposition']).toBe('inline; filename="shot.png"');
    expect(r.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(r.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(r.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-docket-own']).toBeUndefined();
    const plain = await get(t, '/api/docket/boards', proved());
    expect(plain.headers['cache-control']).toBe('no-store');
    expect(plain.headers['content-disposition']).toBeUndefined();
  });

  test("only the published listener reaches Docket's listener for the published port's person", async () => {
    const hub = testHub({
      HUB_PUBLISHED_OWNER: 'sara@example.com',
      HUB_DOCKET_PUBLISHED_URL: `http://${DOCKET_PUBLISHED_HOST}`,
    });
    useMode(hub, 'tailscale');
    const published = { ...hub, app: hub.hub.hub.server({ published: true }) };
    expect((await get(published, '/api/docket/boards')).status).toBe(200);
    expect((await get(hub, '/api/docket/boards')).status).toBe(403); // the listener companions and the edge reach
    expect((await get(hub, '/api/docket/boards', proved('sara@example.com'))).status).toBe(200);
    expect(hub.up.docketListeners).toEqual([DOCKET_PUBLISHED_HOST, 'docket']);
  });

  test('nobody unproven reaches Docket, and Docket down says so', async () => {
    const { 'x-agentlab-proof': _proof, ...unproven } = proved('sara@example.com');
    const signedIn = testHub(); // in a signed-in mode, where the gate's proof decides
    useMode(signedIn, 'cloudflare-access');
    expect((await get(signedIn, '/api/docket/boards', unproven)).status).toBe(403);
    expect(signedIn.up.docketAsked).toEqual([]);
    t.up.down.add('docket');
    const down = await get(t, '/api/docket/boards', proved());
    expect([down.status, (down.json as Json)['error']]).toEqual([502, 'Docket is not reachable right now.']);
  });
});

describe("Home's Docket rows", () => {
  const ask = (kind: 'plan' | 'merge' | 'question', issue: string, companion = '') => ({
    issue,
    board: 'ENG',
    title: `Title of ${issue}`,
    kind,
    text: kind === 'question' ? 'Which region first?' : '',
    by: { kind: 'agent' as const, name: companion || 'sara', agent: 'sara', companion },
    pr: kind === 'merge' ? { repo: 'example/app', number: 42, url: 'https://github.com/example/app/pull/42' } : null,
    at: 1_700_000_000_000,
  });
  const notice = (id: number, kind: 'mention' | 'reply' | 'assigned' | 'status', read = false) => ({
    id,
    issue: 'ENG-9',
    board: 'ENG',
    title: 'Sign in with a passkey',
    kind,
    by: 'Yosef',
    actor: { kind: 'person' as const, name: 'Yosef', agent: '', companion: '' },
    comment: kind === 'status' || kind === 'assigned' ? '' : `c${id}`,
    excerpt: kind === 'status' || kind === 'assigned' ? '' : 'Can you check Safari on iOS?',
    canceled: false,
    at: 1_700_000_000_000,
    read,
  });
  const needsOf = async (email: string): Promise<Json[]> =>
    ((await overview(viewAs(t, email))) as { needs: Json[] }).needs.filter((n) =>
      String(n['key']).startsWith('docket:'),
    );

  test("each issue waiting on its owner is its own row in the owner's needs-you alone, saying what it asks", async () => {
    const asks = [ask('plan', 'ENG-1'), ask('merge', 'ENG-2', 'Leafy'), ask('question', 'ENG-3')];
    t.up.docketNeeds['sara@example.com'] = { asks };
    const hers = await needsOf('sara@example.com');
    expect(hers.map((n) => [n['ref'], n['title'], n['badge'], n['detail'], n['count'], n['to']])).toEqual([
      ['ENG-1', 'Title of ENG-1', 'plan', 'sara’s plan is ready to approve', 1, '/docket/ENG-1#ask'],
      ['ENG-2', 'Title of ENG-2', 'merge', 'Leafy asks: merge example/app#42?', 1, '/docket/ENG-2#ask'],
      ['ENG-3', 'Title of ENG-3', 'question', 'sara asks: Which region first?', 1, '/docket/ENG-3#ask'],
    ]);
    expect(hers[1]?.['actor']).toEqual({ kind: 'companion', name: 'Leafy', avatar: '', agent: 'sara', app: '' });
    expect(hers[0]?.['actor']).toMatchObject({ kind: 'agent', agent: 'sara' });
    expect(await needsOf('admin@example.com')).toEqual([]);
    const sara = proved('sara@example.com');
    const attention = ((await get(t, '/api/nav', sara)).json as { attention: number }).attention;
    t.up.docketNeeds['sara@example.com'] = { asks: [] };
    expect(((await get(t, '/api/nav', sara)).json as { attention: number }).attention).toBe(attention - 3);
  });

  test('each notice is its own row, worth a look: who, what they wrote, the comment to open, read or not', async () => {
    const notices = [notice(4, 'mention'), notice(3, 'reply', true), notice(2, 'assigned'), notice(1, 'status')];
    t.up.docketNeeds['sara@example.com'] = { notices, unread: 3 };
    const rows = await needsOf('sara@example.com');
    expect(rows.map((n) => [n['badge'], n['detail'], n['to'], n['count'], n['notice']])).toEqual([
      [
        'mention',
        'Yosef mentioned you: Can you check Safari on iOS?',
        '/docket/ENG-9#comment-c4',
        0,
        { id: 4, read: false },
      ],
      [
        'comment',
        'Yosef commented: Can you check Safari on iOS?',
        '/docket/ENG-9#comment-c3',
        0,
        { id: 3, read: true },
      ],
      ['assigned', 'Assigned to you by Yosef', '/docket/ENG-9', 0, { id: 2, read: false }],
      ['done', 'Yosef marked it done', '/docket/ENG-9', 0, { id: 1, read: false }],
    ]);
    expect(rows[0]).toMatchObject({
      ref: 'ENG-9',
      title: 'Sign in with a passkey',
      actor: { kind: 'person', name: 'Yosef' },
      dismiss: { url: '/api/docket/dismiss-notice', body: { notice: 4 } },
    });
    t.up.docketNeeds['sara@example.com'] = {};
  });

  test("a run stuck in the queue, or a failed call, is in its owner's needs-you with a way to it", async () => {
    const stuck = [{ issue: 'ENG-4', board: 'ENG', title: 'Stuck one', agent: 'sara', at: 1_700_000_000_000 }];
    const failed = [
      {
        issue: 'ENG-5',
        board: 'ENG',
        title: 'Failed one',
        job: 'call-1',
        what: 'Start sara’s work',
        reason: 'unreachable',
        agent: 'sara',
        at: 1,
      },
    ];
    t.up.docketNeeds['sara@example.com'] = { stuck, failed };
    const [s, f] = await needsOf('sara@example.com');
    expect(s).toMatchObject({ tone: 'bad', count: 1, ref: 'ENG-4', badge: 'failed', to: '/docket/ENG-4' });
    expect(String(s?.['detail'])).toContain('try again');
    expect(f).toMatchObject({ tone: 'bad', count: 0, ref: 'ENG-5', detail: 'Start sara’s work failed: unreachable' });
    expect(((f?.['actions'] ?? []) as Json[]).map((a) => [a['label'], a['url'], a['body']])).toEqual([
      ['Retry', '/api/docket/retry-job', { issue: 'ENG-5', job: 'call-1' }],
    ]);
    t.up.docketNeeds['sara@example.com'] = {};
  });

  test("while Docket's changes feed is open its rows are kept, until it says something changed", async () => {
    t.up.docketNeeds['sara@example.com'] = {
      asks: [ask('plan', 'ENG-1'), ask('merge', 'ENG-2'), ask('plan', 'ENG-3')],
    };
    const sara = proved('sara@example.com');
    const attention = async () => ((await get(t, '/api/nav', sara)).json as { attention: number }).attention;
    t.hub.docket.changed(true);
    const before = await attention();
    const looks = t.up.docketNeedsAsked;
    t.up.docketNeeds['sara@example.com'] = { asks: [] };
    expect([await attention(), t.up.docketNeedsAsked]).toEqual([before, looks]); // kept: Docket isn't asked
    t.hub.docket.changed(true); // the feed told a change
    expect(await attention()).toBe(before - 3);
    const asked = t.up.docketNeedsAsked;
    const perLook = asked - looks; // the menu's one look, after the change
    expect(perLook).toBeGreaterThan(0);
    t.hub.docket.changed(false); // the feed is down: every look asks
    await attention();
    await attention();
    expect(t.up.docketNeedsAsked).toBe(asked + 2 * perLook);
    t.up.docketNeeds['sara@example.com'] = {};
  });

  test("a run its agent can resume is in its owner's needs-you, counted, with Resume and Dismiss on its issue", async () => {
    const resumes = [
      {
        issue: 'ENG-6250',
        board: 'ENG',
        title: 'Webhooks',
        stage: 'stopped' as const,
        kind: 'approved' as const,
        agent: 'sara',
        at: 1,
      },
      {
        issue: 'ENG-7',
        board: 'ENG',
        title: 'Limits',
        stage: 'failed' as const,
        kind: 'review' as const,
        agent: 'sara',
        at: 2,
      },
    ];
    t.up.docketNeeds['sara@example.com'] = { resumes };
    const sara = proved('sara@example.com');
    const before = ((await get(t, '/api/nav', sara)).json as { attention: number }).attention;
    const [back, review] = await needsOf('sara@example.com');
    expect(back).toMatchObject({
      tone: 'warn',
      count: 1,
      ref: 'ENG-6250',
      title: 'Webhooks',
      detail: 'sara’s run stopped after its plan was approved',
      to: '/docket/ENG-6250',
      dismiss: { label: 'Dismiss', url: '/api/docket/dismiss-resume', body: { issue: 'ENG-6250' } },
    });
    expect(((back?.['actions'] ?? []) as Json[]).map((a) => [a['label'], a['url'], a['body']])).toEqual([
      ['Resume · back to work', '/api/docket/resume', { issue: 'ENG-6250' }],
    ]);
    expect(review).toMatchObject({ badge: 'review', detail: 'sara’s run failed with its PR in review' });
    expect(((review?.['actions'] ?? []) as Json[]).map((a) => a['label'])).toEqual(['Resume · review again']);
    t.up.docketNeeds['sara@example.com'] = { resumes: [] };
    expect(((await get(t, '/api/nav', sara)).json as { attention: number }).attention).toBe(before - 2);
  });

  test('Home goes on when Docket does not answer', async () => {
    t.up.docketNeeds['sara@example.com'] = { asks: [ask('plan', 'ENG-1')] };
    t.up.down.add('docket');
    expect(await needsOf('sara@example.com')).toEqual([]);
  });
});

describe("Docket's notices", () => {
  test("one push to each of the person's devices, naming the issue but never its text", async () => {
    Effect.runSync(t.hub.push.subscribe('sara@example.com', subscription()));
    const notice = { person: 'Sara@example.com', kind: 'mention', issue: 'ENG-12', board: 'eng', unread: 4 };
    const r = await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: notice });
    expect(r.statusCode).toBe(200);
    expect(t.background.pushes).toEqual([
      {
        person: 'sara@example.com',
        endpoint: 'https://push.example.com/send/d',
        case: 'docket/eng/ENG-12',
        message: {
          title: 'Docket · ENG-12',
          body: 'Someone mentioned you',
          url: '/docket?issue=ENG-12',
          tag: 'docket/eng/ENG-12',
          badge: 4,
        },
      },
    ]);
    const invite = { person: 'sara@example.com', kind: 'invite', issue: '', board: 'eng', unread: 5 };
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: invite });
    expect(t.background.pushes.at(-1)?.message).toMatchObject({ title: 'Docket · eng', url: '/docket?inbox=1' });
    const closed = { person: 'sara@example.com', kind: 'status', issue: 'ENG-12', board: 'eng', unread: 6 };
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: closed });
    expect(t.background.pushes.at(-1)?.message).toEqual({
      title: 'Docket · ENG-12',
      body: 'An issue you follow is closed',
      url: '/docket?issue=ENG-12',
      tag: 'docket/eng/ENG-12',
      badge: 6,
    });
  });

  test('an ask (a run waiting on its owner) also pings their iPhone once, with no text of the issue', async () => {
    t.hub.push.update('sara@example.com', { device_key: 'SaraKey' });
    const ask = { person: 'sara@example.com', kind: 'ask', issue: 'ENG-12', board: 'eng', unread: 1 };
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: ask });
    expect(t.background.pings).toHaveLength(1);
    expect(t.background.pings[0]).toMatchObject({
      person: 'sara@example.com',
      title: '✋ Docket · ENG-12',
      body: 'Your agent asks you about an issue',
      level: 'timeSensitive',
    });
    const mention = { ...ask, kind: 'mention' };
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: mention });
    expect(t.background.pings).toHaveLength(1); // only what waits on them pings the phone
  });

  test('an ask pings nobody whose phone is muted, unlinked or needs registering again', async () => {
    const ask = { person: 'sara@example.com', kind: 'ask', issue: 'ENG-12', board: 'eng', unread: 1 };
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: ask }); // unlinked
    t.hub.push.update('sara@example.com', { device_key: 'SaraKey', muted: true });
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: ask });
    t.hub.push.update('sara@example.com', {
      muted: false,
      reregister: { at: 1, reason: 'device token invalid' },
    });
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: ask });
    expect(t.background.pings).toEqual([]);
  });

  test("only Docket's own address is heard: an agent on the same network pushes to nobody", async () => {
    Effect.runSync(t.hub.push.subscribe('sara@example.com', subscription()));
    const notice = { person: 'sara@example.com', kind: 'mention', issue: 'ENG-12', board: 'eng', unread: 1 };
    const elsewhere = t.hub.hub.internal('192.0.2.10');
    const refused = await elsewhere.inject({ method: 'POST', url: '/api/docket-notify', payload: notice });
    expect(refused.statusCode).toBe(403);
    expect((await elsewhere.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect(t.background.pushes).toEqual([]);
    const docket = t.hub.hub.internal('127.0.0.1');
    const heard = await docket.inject({ method: 'POST', url: '/api/docket-notify', payload: notice });
    expect(heard.statusCode).toBe(200);
    const mapped = {
      method: 'POST' as const,
      url: '/api/docket-notify',
      payload: notice,
      remoteAddress: '::ffff:127.0.0.1',
    };
    expect((await docket.inject(mapped)).statusCode).toBe(200);
    expect(t.background.pushes).toHaveLength(2);
  });

  test('a notice the contract refuses sends nothing', async () => {
    Effect.runSync(t.hub.push.subscribe('sara@example.com', subscription()));
    const bad = { person: 'sara@example.com', kind: 'gossip', issue: 'ENG-12', board: 'eng', unread: 1 };
    expect((await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: bad })).statusCode).toBe(400);
    expect(t.background.pushes).toEqual([]);
  });
});
