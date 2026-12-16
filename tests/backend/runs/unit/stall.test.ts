// A chat that goes quiet: the reconciler's stall watch holds its run after STALL_MS with no activity, asking its owner;
// a Nudge says continue, a Stop halts the chat.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { STALL_MS } from '@agentlab/core/docket-model';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { folder } from '#backend/src/features/runs/utils/pipeline.ts';
import type { NotWaiting } from '#backend/src/features/runs/errors.ts';
import { decide, startRun, steer } from '#backend/src/features/runs/utils/owner-events.ts';
import { companion, toReview } from '#tests/support/accounts/flows.ts';
import { dispatch, loudLog, PLAN, PR, quietLog, World } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

async function world(): Promise<World> {
  const w = await World.open();
  worlds.push(w);
  return w;
}

// A run whose work chat t1 runs.
async function working(w: World): Promise<void> {
  await w.do('start', startRun(dispatch()));
  await w.look();
  w.hand('t1', 'card.json', PLAN);
  await w.look();
  expect(w.stage()).toBe('working');
}

// No look in between would see anything: the clock jumps, then the run looks once.
async function quiet(w: World, ms: number): Promise<void> {
  await w.pass(ms);
  await w.look();
}

const nudge = { runId: 'run1', ask: 'stalled', yes: true, by: 'owner' } as const;
const stalls = (w: World) => w.link.got.filter((r) => r.ask?.kind === 'stalled');

describe('a chat that goes quiet', () => {
  test('the watch counts from the last activity in the chat, and a usage limit’s reset counts as activity', async () => {
    const w = await world();
    await working(w);
    await quiet(w, STALL_MS - MINUTE_MS);
    expect(stalls(w)).toEqual([]);
    w.t3.ownerWrites('t1'); // activity: the watch counts from here
    await quiet(w, STALL_MS - MINUTE_MS);
    expect(stalls(w)).toEqual([]);
    w.paused = w.nowMs() + 10 * MINUTE_MS; // a usage limit holds the agent: its reset counts as activity
    await w.look();
    w.paused = undefined;
    await quiet(w, STALL_MS - MINUTE_MS);
    expect(stalls(w)).toEqual([]);
    expect(w.stage()).toBe('working');
  });

  test('none for STALL_MS leaves the run stuck, asking its owner once; Nudge says continue and follows the chat again', async () => {
    const w = await world();
    await working(w);
    await quiet(w, STALL_MS);
    expect(w.stage()).toBe('working');
    expect(w.link.last()).toMatchObject({
      stage: 'working',
      ask: {
        kind: 'stalled',
        text: 'No activity in the chat for 2 h. Nudge it to carry on, or stop the run to free its slot.',
      },
    });
    expect(w.facts()?.note).toBe('the chat went quiet');
    await quiet(w, STALL_MS);
    expect(stalls(w)).toHaveLength(1); // stuck: asked once
    expect(await w.do('steer', steer('run1', 'still there?'))).toBe(true);
    // its owner's comment is activity: the held run follows the chat again at its next look
    await w.later('1 minute');
    expect(w.loaded()?.snapshot.context.hold).toBe('');
    await quiet(w, STALL_MS);
    expect(stalls(w)).toHaveLength(2);
    const before = w.t3.sent('t1').length;
    await w.do('decide', decide(nudge));
    await w.look();
    expect(w.link.got.find((r) => r.detail === 'nudged by owner')?.ask).toBeUndefined();
    const sent = w.t3.sent('t1').slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toStartWith('Continue:');
    expect(sent[0]).toContain(`${folder(w.deps, 'run1')}/card.json`);
    w.hand('t1', 'card.json', PR);
    await w.look();
    expect(w.stage()).toBe('reviewing');
    const error = await w.do('decide', decide(nudge)).catch((e: unknown) => e);
    expect((error as NotWaiting).why).toBe('Nothing waits on that answer here.');
  });

  test('Stop on a stuck run stops it and halts its chat', async () => {
    const w = await world();
    await working(w);
    await quiet(w, STALL_MS);
    await w.do('decide', decide({ ...nudge, yes: false }));
    await w.later('1 minute');
    expect(w.t3.stops).toEqual(['t1']);
    expect(w.stage()).toBe('stopped');
  });

  test('the review chat is watched: a Nudge sends continue into it', async () => {
    const w = await world();
    await toReview(w);
    await quiet(w, STALL_MS);
    expect(w.link.lastAsk()?.text).toStartWith('No activity in the review chat for 2 h.');
    const before = w.t3.sent('t2').length;
    await w.do('decide', decide(nudge));
    await w.look();
    const sent = w.t3.sent('t2').slice(before);
    expect(sent[0]).toStartWith('Continue:');
    expect(sent[0]).toContain('review.json');
  });

  test('the companion’s review is not watched: it has its own pickup and answer limits', async () => {
    const w = await world();
    w.bot = true;
    await toReview(w);
    companion(w, 'run1-a1-r0-review', { type: 'take' });
    await quiet(w, STALL_MS - MINUTE_MS);
    expect(stalls(w)).toEqual([]);
    expect(w.stage()).toBe('reviewing');
  });
});
