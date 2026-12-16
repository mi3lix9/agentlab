// The cluster's people: a free handle each from their address, their own choice unique and never another's agent's id,
// someone who left found by no handle while keeping theirs, and the route that answers a refusal with its status.
import { afterAll, describe, expect, test } from 'bun:test';
import { useContracts } from '@agentlab/platform/rpc/fastify';
import { Effect } from 'effect';
import Fastify from 'fastify';
import { ADA, OMAR, SARA, world, type World } from '#tests/backend/support/docket/helpers.ts';
import { connected, ME } from '#tests/backend/support/docket/linear-fake.ts';

const handle = (w: World, email: string, wanted: string, name?: string) =>
  Effect.runSync(w.ctx.services.people.setHandle(email, wanted, name));
const refusal = (w: World, email: string, wanted: string) =>
  Effect.runSync(Effect.flip(w.ctx.services.people.setHandle(email, wanted)));

describe('people', () => {
  test('each gets a free handle from their address; their own choice is unique and never an agent’s id', () => {
    const w = world();
    w.cluster.value = {
      ...w.cluster.value,
      auth: { ...w.cluster.value.auth, admins: [ADA, 'sara@other.org'] },
    };
    expect(w.ctx.people.person(SARA)?.handle).toBe('sara');
    expect(w.ctx.people.person('sara@other.org')?.handle).toBe('sara2');
    expect(w.ctx.people.person(ADA)?.name).toBe('Ada');
    expect(refusal(w, ADA, 'omar')).toMatchObject({ _tag: 'HandleTaken', message: '@omar is taken.' });
    expect(refusal(w, ADA, '1x')._tag).toBe('BadHandle');
    expect(refusal(w, 'nobody@example.com', 'nobody')._tag).toBe('NotInCluster');
    expect(handle(w, ADA, '@Lovelace', 'Ada L.').handle).toBe('lovelace');
    expect(w.ctx.people.byHandle('lovelace')?.email).toBe(ADA);
    expect(handle(w, SARA, 'sara').handle).toBe('sara'); // her own agent's id is hers to take
  });

  test('someone who left the cluster is found by no handle, and their handle stays theirs', () => {
    const w = world();
    expect(handle(w, ADA, 'lovelace').handle).toBe('lovelace');
    w.cluster.value = { ...w.cluster.value, auth: { ...w.cluster.value.auth, admins: [] } };
    expect(w.ctx.people.byHandle('lovelace')).toBeUndefined();
    expect(w.ctx.people.person(ADA)?.handle).toBe('lovelace'); // their history still reads with their name
    expect(refusal(w, SARA, 'lovelace').message).toBe('@lovelace is taken.');
  });
});

describe('the names people go by', () => {
  test('their own choice, else their name in Linear once they connect a key, else the hub’s; never their handle', async () => {
    const w = world();
    expect(w.ctx.people.displayName(SARA)).toBe('Sara');
    handle(w, SARA, 'sb');
    expect(w.ctx.people.displayName(SARA)).toBe('Sara');
    const s = await connected();
    expect(s.w.ctx.people.displayName(SARA)).toBe(ME.name);
    expect(s.w.ctx.people.displayName(OMAR)).toBe('Omar'); // not whose key it is
    handle(s.w, SARA, 'sb');
    expect(s.w.ctx.people.displayName(SARA)).toBe(ME.name);
    handle(s.w, SARA, 'sb', 'Sara B.');
    expect(s.w.ctx.people.displayName(SARA)).toBe('Sara B.');
  });
});

describe('the handle route', () => {
  const app = Fastify({ logger: false });
  afterAll(async () => {
    await app.close();
  });

  test('sets the viewer’s handle, and a refusal answers with its status and message', async () => {
    const w = world();
    let viewer = OMAR;
    useContracts(app);
    w.ctx.services.peopleController.routes(app, () => ({ email: viewer }));
    const set = (h: string) => app.inject({ method: 'POST', url: '/api/docket/set-handle', payload: { handle: h } });
    const done = await set('om');
    expect(done.statusCode).toBe(200);
    expect(done.json()).toEqual({ message: 'You are @om.', issue: null });
    expect((await set('sara')).statusCode).toBe(400);
    viewer = 'nobody@example.com';
    const outsider = await set('nobody');
    expect(outsider.statusCode).toBe(403);
    expect(outsider.body).toContain('not one of this cluster');
  });
});
