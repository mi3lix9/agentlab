// The e2e's run, against T3 as it really is to the core (its database, its CLI, its socket) through the live T3
// service: plan, the owner's OK, work, PR, review, fixes, review again, merge, with T3 restarting where a test says.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'bun:test';
import type { T3Client } from '@agentlab/t3';
import { Effect } from 'effect';
import { folder } from '#backend/src/features/runs/utils/pipeline.ts';
import { decide, startRun } from '#backend/src/features/runs/utils/owner-events.ts';
import { liveT3 } from '#backend/src/features/runs/utils/services.ts';
import { T3Sim } from './t3-sim.ts';
import { dispatch, PLAN, PR, World } from './world.ts';

const opened: { w: World; sim: T3Sim }[] = [];

// Closes every world the file's tests opened: call in afterEach.
export async function closeAll(): Promise<void> {
  for (const { w, sim } of opened.splice(0)) {
    sim.close();
    await w.close();
  }
}

export async function world(lagMs = 0): Promise<{ w: World; sim: T3Sim }> {
  const w = await World.open();
  const sim = new T3Sim(w);
  w.useT3(liveT3(counted(w, w.ctx.t3.client(), lagMs), w.ctx.t3.unreachable));
  w.ioMs = 1;
  opened.push({ w, sim });
  return { w, sim };
}

// The calls the core makes, each counted as real IO while it is out (World.real): the world's clock waits for them.
// `lagMs` is real time each takes on top, as on a busy host.
function counted(w: World, c: T3Client, lagMs: number): T3Client {
  const out = <A, E>(call: Effect.Effect<A, E>) =>
    w.real(lagMs ? Effect.promise(() => Bun.sleep(lagMs)).pipe(Effect.andThen(call)) : call);
  return {
    ...c,
    start: (s) => out(c.start(s)),
    message: (thread, text, key) => out(c.message(thread, text, key)),
    landed: (keys) => out(c.landed(keys)),
    turn: (thread) => out(c.turn(thread)),
    runs: (thread) => out(c.runs(thread)),
    interrupt: (thread) => out(c.interrupt(thread)),
  };
}

// The chat hands `name` over and its turn ends.
function hand(w: World, sim: T3Sim, thread: string, name: string, data: unknown): void {
  const dir = folder(w.deps, 'run1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(data));
  sim.finish(thread);
}

const work = (w: World) => w.chats().work;
const review = (w: World) => w.chats().review;

// The run's way, one step at a time; each ends where the run waits on someone else.
export const STEPS: { name: string; go: (w: World, sim: T3Sim) => Promise<void> | void }[] = [
  { name: 'start', go: (w) => w.do('start', startRun(dispatch({}, { plans: 'always' }))) },
  {
    name: 'plan',
    go: (w, sim) => {
      hand(w, sim, sim.threads()[0] ?? '', 'card.json', PLAN);
    },
  },
  { name: 'OK', go: (w) => w.do('decide', decide({ runId: 'run1', ask: 'plan', yes: true, by: 'owner' })) },
  {
    name: 'PR',
    go: (w, sim) => {
      hand(w, sim, work(w), 'card.json', PR);
    },
  },
  {
    name: 'changes',
    go: (w, sim) => {
      hand(w, sim, review(w), 'review.json', {
        verdict: 'changes',
        summary: 'one bug',
        findings: [{ title: 'Off by one' }],
      });
    },
  },
  {
    name: 'fixed',
    go: (w, sim) => {
      hand(w, sim, work(w), 'card.json', { pr: 'acme/app#12', fixed: true });
    },
  },
  {
    name: 'approve',
    go: (w, sim) => {
      hand(w, sim, review(w), 'review.json', { verdict: 'approve', summary: 'good' });
    },
  },
  { name: 'merge', go: (w) => w.do('decide', decide({ runId: 'run1', ask: 'merge', yes: true, by: 'owner' })) },
];

// Where the run waits after each step.
export const WAITS = ['planning', 'plan_ok', 'working', 'reviewing', 'fixing', 'reviewing', 'merge_ok', 'merged'];

// Runs the whole way, T3 restarting before step `at`: down for a while between two calls, or cutting the next call
// (it lands, T3 goes down before it answers). The stage after each step.
export async function whole(
  restart?: { at: number; how: 'between' | 'during' },
  lagMs = 0,
): Promise<{ w: World; sim: T3Sim; stages: string[] }> {
  const { w, sim } = await world(lagMs);
  const stages: string[] = [];
  for (const [i, step] of STEPS.entries()) {
    if (restart?.at === i && restart.how === 'between') await sim.restart(90);
    if (restart?.at === i && restart.how === 'during') sim.restartDuringNextWrite();
    if (step.name !== 'start') await waitFor(w, sim, i);
    await step.go(w, sim);
    await sim.pass(10);
    stages.push(w.stage() ?? '');
  }
  await sim.pass(60);
  expect(sim.cutDone).toBe(true); // a restart set to cut a call did cut one
  return { w, sim, stages };
}

// A step that hands something over needs its chat running, as a chat only writes while it runs; a turn a restart cut
// runs again once the run tells it to carry on.
async function waitFor(w: World, sim: T3Sim, i: number): Promise<void> {
  const name = STEPS[i]?.name ?? '';
  const thread =
    name === 'plan' ? (sim.threads()[0] ?? '') : ['changes', 'approve'].includes(name) ? review(w) : work(w);
  if (['OK', 'merge'].includes(name)) return;
  for (let n = 0; n < 30 && !sim.running(thread); n += 1) await sim.pass(10);
  expect({ step: name, running: sim.running(thread) }).toEqual({ step: name, running: true });
}

// Merged with two chats, every message sent once, every report once and in order, nothing left owed or waiting.
export function expectClean(w: World, sim: T3Sim): void {
  expect(w.stage()).toBe('merged');
  expect(sim.threads()).toEqual(['t1', 't2']); // no new chat for a retry
  const said = sim.said().filter((m) => m.by === 'agent');
  const twice = said.filter((m, i) => said.findIndex((o) => o.thread === m.thread && o.text === m.text) !== i);
  expect(twice.map((m) => `${m.thread}: ${m.text.slice(0, 80)}`)).toEqual([]);
  expect(said.some((m) => m.text.includes('Go: the plan is approved'))).toBe(true);
  const seqs = w.link.got.map((r) => r.seq ?? 0);
  expect(seqs).toEqual(seqs.toSorted((a, b) => a - b));
  expect(new Set(seqs).size).toBe(seqs.length);
  expect(w.link.last()?.stage).toBe('merged');
  expect(w.outbox().filter((e) => e.state === 'pending' || e.state === 'held')).toEqual([]); // dropped: no longer wanted
  expect(w.facts()?.heldMs ?? 0).toBe(0);
}
