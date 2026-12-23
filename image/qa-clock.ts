// The clock of the pages QA opens: it runs faster than the wall's, so a step doesn't sit through an animation or a
// debounce, and a fixed wait ends when nothing is left to happen. Timers, frames, event times and the page's own clock keep in step with each other.
import type { BrowserContext, Page } from 'playwright';

export const RATE = 20; // an animation is a handful of frames then; faster than that wins nothing more
type Timer = (run: unknown, ms?: number, ...args: unknown[]) => unknown;
type OnFrame = (run: (t: number) => void) => unknown;
interface Moving {
  playState: string;
  effect: { getComputedTiming: () => { endTime?: unknown } } | null;
}
interface Clocked {
  qaClock?: (rate: number) => void;
  qaRest?: (ms: number) => Promise<void>;
  performance: { now: () => number };
  requestAnimationFrame: OnFrame;
  cancelAnimationFrame: (id: unknown) => void;
  clearTimeout: (id: unknown) => void;
  clearInterval: (id: unknown) => void;
  document?: { getAnimations: () => Moving[] };
  setTimeout: Timer;
  setInterval: Timer;
  Event: { prototype: object };
}

/** Runs inside the page, so it uses nothing from this file. */
export function speedUp(first: number, page = globalThis as unknown as Clocked): void {
  if (page.qaClock) {
    page.qaClock(first);
    return;
  }
  // a request's time limit, a poll: those are about the world outside the page, and stay as they are
  const LONG = { setTimeout: 5000, setInterval: 1000 };
  const STILL = 150; // a worker's answer or a render may still come within it
  const real = page.performance.now.bind(page.performance);
  let rate = first;
  let since = real();
  let from = since;
  const at = (t: number) => from + (t - since) * (t < since ? 1 : rate);
  page.qaClock = (next) => {
    const now = real();
    from = at(now);
    since = now;
    rate = next;
  };
  page.performance.now = () => at(real());
  const frame: OnFrame = page.requestAnimationFrame.bind(page);
  const due = new Map<unknown, number>(); // what the page still has to run, and when; a frame is always soon
  page.requestAnimationFrame = (run) => {
    const id = frame((t) => {
      due.delete(`frame ${String(id)}`);
      run(at(t));
    });
    due.set(`frame ${String(id)}`, 0);
    return id;
  };
  const later: Timer = page.setTimeout.bind(page);
  const every: Timer = page.setInterval.bind(page);
  page.setTimeout = (run, ms = 0, ...args) => {
    const wait = ms < LONG.setTimeout ? ms / rate : ms;
    const id = later(
      (...given: unknown[]) => {
        due.delete(id);
        if (typeof run === 'function') Reflect.apply(run, page, given);
      },
      wait,
      ...args,
    );
    due.set(id, real() + wait);
    return id;
  };
  page.setInterval = (run, ms = 0, ...args) => {
    const wait = ms < LONG.setInterval ? ms / rate : ms;
    const id = every(
      (...given: unknown[]) => {
        due.set(id, real() + wait);
        if (typeof run === 'function') Reflect.apply(run, page, given);
      },
      wait,
      ...args,
    );
    due.set(id, real() + wait);
    return id;
  };
  for (const [name, key] of [
    ['clearTimeout', ''],
    ['clearInterval', ''],
    ['cancelAnimationFrame', 'frame '],
  ] as const) {
    const clear = page[name].bind(page);
    page[name] = (id) => {
      due.delete(key ? key + String(id) : id);
      clear(id);
    };
  }
  // Waits `ms`, or until nothing is due before then and it has stayed so for a moment.
  page.qaRest = async (ms) => {
    const until = real() + ms;
    let still = real();
    while (real() < until) {
      const moving = page.document
        ?.getAnimations()
        .some((a) => a.playState === 'running' && a.effect?.getComputedTiming().endTime !== Infinity);
      if (moving || [...due.values()].some((t) => t < until)) still = real();
      if (real() - still >= STILL) return;
      await new Promise((done) => {
        later(done, 20);
      });
    }
  };
  const time = Object.getOwnPropertyDescriptor(page.Event.prototype, 'timeStamp');
  if (time) {
    const get = Reflect.get(time, 'get') as () => number;
    Object.defineProperty(page.Event.prototype, 'timeStamp', {
      ...time,
      get(this: Event) {
        return at(Reflect.apply(get, this, []));
      },
    });
  }
}

const SHORT = 400; // the gap of a double click, a moment within a motion: these are meant as they are
const STREAM = 10_000; // a request open for longer is a stream
const rates = new WeakMap<Page, (rate: number) => Promise<void>>();

/** Sets how fast a page's clock runs, here and after its next load; 1 is the wall's. */
export async function pace(page: Page, rate: number): Promise<void> {
  const set = rates.get(page);
  if (!set) throw new Error('open the page with the browser of this session (browser.newContext) to set its pace');
  await set(rate);
}

async function clocked(page: Page, first: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Animation.enable'); // CSS transitions and animations
  const wait = page.waitForTimeout.bind(page);
  let rate = first;
  const open = new Map<unknown, number>();
  let held = false; // a pressed button: how long is what the page looks at
  for (const [name, down] of [
    ['down', true],
    ['up', false],
  ] as const) {
    const press = page.mouse[name].bind(page.mouse);
    page.mouse[name] = async (options) => {
      held = down;
      await press(options);
    };
  }
  page.on('request', (r) => {
    if (r.resourceType() !== 'eventsource') open.set(r, Date.now());
  });
  let answers = 0;
  const answered = (r: unknown) => {
    open.delete(r);
    answers++;
  };
  page.on('requestfinished', answered);
  page.on('requestfailed', answered);
  const set = async (next: number) => {
    rate = next;
    await cdp.send('Animation.setPlaybackRate', { playbackRate: rate });
    await page.addInitScript(speedUp, rate);
    await page.evaluate(speedUp, rate);
  };
  rates.set(page, set);
  // A fixed wait is there for what comes: it ends once the page is at rest and its requests are answered.
  page.waitForTimeout = async (ms) => {
    if (held || ms <= SHORT) return wait(ms / rate);
    const start = Date.now();
    const left = () => ms - (Date.now() - start);
    const asked = () => [...open.values()].some((t) => Date.now() - t < STREAM);
    let before;
    do {
      before = answers;
      const time = Math.max(0, asked() ? left() : ms / rate - (Date.now() - start));
      // a page that is loading another address has no answer
      await page.evaluate((t) => (globalThis as unknown as Clocked).qaRest?.(t), time).catch(() => wait(100));
      // what came in meanwhile may set more off
    } while ((asked() || answers !== before) && left() > 0);
  };
  await set(rate);
}

/** Every page the context opens from now on has the fast clock. */
export function clock(context: BrowserContext): BrowserContext {
  const open = context.newPage.bind(context);
  context.newPage = async () => {
    const page = await open();
    await clocked(page, RATE);
    return page;
  };
  return context;
}
