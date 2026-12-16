// A run while something passing holds it: a T3 restart whose new start is not written yet, or the agent's usage limit
// holding its chat or its companion's review.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { RESTART_CUT_MS } from '@agentlab/t3';
import { approved, companion, toReview } from '#tests/support/accounts/flows.ts';
import { loudLog, quietLog, World } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

async function world(): Promise<World> {
  const w = await World.open();
  w.t3.started = w.nowMs() - HOUR_MS; // the server running since an hour ago
  worlds.push(w);
  return w;
}

async function working(w: World): Promise<void> {
  await approved(w);
  await w.look();
  expect(w.stage()).toBe('working');
}

describe('a cut T3 has not yet called a restart', () => {
  test('a cut seen before T3 wrote its new start is a restart once it does: no hold, no "You stopped"', async () => {
    const w = await world();
    await working(w);
    w.t3.ownerStops('t1'); // a deploy cancels the turn before T3 writes its new start
    await w.look();
    expect(w.loaded()?.snapshot.context.hold).toBe('');
    expect(w.link.lastAsk()?.kind).toBe('plan'); // the plan's, from before: nothing asks about the cut
    w.t3.started = w.nowMs(); // T3 started: the cut was its restart
    await w.later('3 minutes');
    expect(w.loaded()?.snapshot.context.hold).toBe('');
    expect(w.t3.sent('t1').at(-1)).toStartWith('Your last turn was cut off because T3 restarted');
  });

  test('a cut with no restart within RESTART_CUT_MS is its owner stopping it: the run holds', async () => {
    const w = await world();
    await working(w);
    w.t3.ownerStops('t1');
    await w.look();
    expect(w.loaded()?.snapshot.context.hold).toBe('');
    await w.later(RESTART_CUT_MS);
    expect(w.loaded()?.snapshot.context.hold).toBe('owner');
    expect(w.link.lastAsk()?.text).toContain('You stopped the chat in T3');
  });
});

describe('a usage limit holding a running run', () => {
  test('its card says paused and until when, keeping what the stage said; it clears when the limit lifts', async () => {
    const w = await world();
    await working(w);
    const said = w.link.last()?.detail;
    const until = w.nowMs() + HOUR_MS;
    w.paused = until;
    await w.look();
    expect(w.link.last()).toMatchObject({ stage: 'working', wait: { why: 'usage', until, ahead: 0 } });
    await w.look();
    expect(w.link.got.filter((r) => r.wait)).toHaveLength(1); // told once per reset
    w.paused = undefined;
    await w.look();
    expect(w.link.last()).toMatchObject({ stage: 'working', wait: null });
    expect(w.link.got.filter((r) => r.wait !== undefined).length).toBe(2);
    expect(said).toBeDefined();
  });

  test("the time a limit holds the companion's review does not count toward its answer cap", async () => {
    const w = await world();
    w.bot = true;
    w.deps.companionWaitMs = 120_000;
    await toReview(w);
    w.deps.pollMs = 10_000; // its looks while it waits: fewer, for a test that waits minutes
    companion(w, 'run1-a1-r0-review', { type: 'take' });
    w.paused = w.nowMs() + HOUR_MS;
    await w.later('3 minutes'); // past companionWaitMs, all of it held by the limit
    expect(w.link.last()?.wait).toMatchObject({ why: 'usage' });
    expect(w.stage()).toBe('reviewing');
    expect(w.facts()?.reviewBy).toBe('companion');
    w.paused = undefined;
    await w.later('1 minute');
    expect(w.facts()?.reviewBy).toBe('companion'); // half its wait, unheld
    await w.later('70 seconds');
    expect(w.facts()?.reviewBy).toBe('agent');
  });
});
