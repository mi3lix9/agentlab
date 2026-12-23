// image/qa-clock.ts: the fast clock of the pages QA opens, over a page whose real clock the test moves.
import { describe, expect, test } from 'bun:test';
import { speedUp } from '#image/qa-clock.ts';

function page() {
  const p = {
    t: 1000,
    started: [] as [string, number][],
    performance: { now: () => p.t },
    requestAnimationFrame: (run: (t: number) => void) => {
      queueMicrotask(() => {
        run(p.t);
      });
    },
    cancelAnimationFrame: () => {},
    clearTimeout: () => {},
    clearInterval: () => {},
    setTimeout: (_run: unknown, ms: number) => p.started.push(['timeout', ms]),
    setInterval: (_run: unknown, ms: number) => p.started.push(['interval', ms]),
    Event: class {
      get timeStamp() {
        return p.t;
      }
    },
  };
  return p;
}
const start = (p: ReturnType<typeof page>, rate: number) => {
  speedUp(rate, p as never);
};

test('the clock, the frames and the events of a page run faster together', async () => {
  const p = page();
  start(p, 5);
  p.t += 100;
  let frame = 0;
  p.requestAnimationFrame((t) => (frame = t));
  await Promise.resolve();
  expect([p.performance.now(), frame, new p.Event().timeStamp]).toEqual([1500, 1500, 1500]);
});

test('short timers get shorter; a time limit and a poll stay as they are', () => {
  const p = page();
  start(p, 5);
  p.setTimeout(null, 300);
  p.setTimeout(null, 5000);
  p.setInterval(null, 100);
  p.setInterval(null, 2000);
  expect(p.started).toEqual([
    ['timeout', 60],
    ['timeout', 5000],
    ['interval', 20],
    ['interval', 2000],
  ]);
});

test('another pace goes on from the time it is, never back', () => {
  const p = page();
  start(p, 5);
  p.t += 100;
  start(p, 1);
  expect(p.performance.now()).toBe(1500);
  p.t += 100;
  expect(p.performance.now()).toBe(1600);
  p.setTimeout(null, 300);
  expect(p.started).toEqual([['timeout', 300]]);
});

describe('a rest', () => {
  // a page on the real clock, whose timers and frames are the process's
  function live() {
    const frames = new Map<number, ReturnType<typeof setTimeout>>();
    let last = 0;
    const p = {
      performance: { now: performance.now.bind(performance) },
      requestAnimationFrame: (run: (t: number) => void) => {
        last += 1;
        const id = last;
        const later = setTimeout(() => {
          run(performance.now());
        }, 16);
        frames.set(id, later);
        return id;
      },
      cancelAnimationFrame: (id: number) => {
        clearTimeout(frames.get(id));
      },
      setTimeout,
      setInterval,
      clearTimeout,
      clearInterval,
      Event: { prototype: {} },
      qaRest: async (_ms: number) => {},
    };
    start(p as never, 1);
    return p;
  }
  const took = async (p: ReturnType<typeof live>, ms: number) => {
    const from = performance.now();
    await p.qaRest(ms);
    return performance.now() - from;
  };

  test('ends when nothing is due, however long the wait', async () => {
    const p = live();
    const far = p.setTimeout(() => {}, 60_000);
    expect(await took(p, 3000)).toBeLessThan(600);
    p.clearTimeout(far);
  });

  test('stays for what is due within it, and for what that sets off', async () => {
    const p = live();
    let done = 0;
    p.setTimeout(() => {
      p.requestAnimationFrame(() => {
        p.setTimeout(() => (done = performance.now()), 200);
      });
    }, 200);
    await took(p, 3000);
    expect(done).toBeGreaterThan(0);
  });

  test('is never longer than the wait it stands for', async () => {
    const p = live();
    const again = () => {
      id = p.requestAnimationFrame(again);
    };
    let id = p.requestAnimationFrame(again);
    const ms = await took(p, 400);
    p.cancelAnimationFrame(id);
    expect(ms).toBeGreaterThan(380);
    expect(ms).toBeLessThan(700);
  });
});
