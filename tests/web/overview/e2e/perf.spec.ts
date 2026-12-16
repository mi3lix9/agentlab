import { expect, test, type Page } from '@playwright/test';

// Guards for how much the hub does on its own: no loop of animation frames while nothing moves, few renders between
// polls, no filter over the whole page, and a scroll that keeps up on a slowed phone. Ceilings sit well clear of
// today's numbers (agents share the machine) and well under what each regression looked like.

const COMPANION = '/companions/scout';
// layout reads a scroll frame may make: about 45 now, 1,600 before the glass measured text a line at a time
const READS = 300;
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

// Counts React commits (the devtools hook works in production builds), layout reads, and frames in which an
// animation-frame callback asked for another: a loop asks every frame.
function probe() {
  const seen = { commits: 0, frames: 0, chained: 0, reads: 0, on: false };
  // layout read back by script: what the glass's WebKit drawing did per letter and per frame
  for (const [proto, name] of [
    [Range.prototype, 'getClientRects'],
    [Element.prototype, 'getBoundingClientRect'],
  ] as const) {
    const read = proto[name] as (this: unknown) => unknown;
    Object.defineProperty(proto, name, {
      value(this: unknown) {
        if (seen.on) seen.reads++;
        return read.call(this);
      },
    });
  }
  Object.assign(window, { agentlabPerf: seen });
  /* oxlint-disable no-empty-function -- React calls every hook of its devtools; only commits are counted */
  Object.assign(window, {
    __REACT_DEVTOOLS_GLOBAL_HOOK__: {
      supportsFiber: true,
      renderers: new Map(),
      inject: () => 1,
      onScheduleFiberRoot() {},
      onCommitFiberRoot() {
        if (seen.on) seen.commits++;
      },
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
      checkDCE() {},
    },
  });
  /* oxlint-enable no-empty-function */
  const raf = window.requestAnimationFrame.bind(window);
  let inside = false;
  let asked = false;
  /* oxlint-disable promise/prefer-await-to-callbacks -- it wraps requestAnimationFrame, a callback API */
  window.requestAnimationFrame = (cb) => {
    if (inside) asked = true;
    return raf((t) => {
      inside = true;
      try {
        cb(t);
      } finally {
        inside = false;
      }
    });
  };
  /* oxlint-enable promise/prefer-await-to-callbacks */
  // one count per frame: whether any callback in it asked for the next
  const tick = () => {
    if (seen.on) {
      seen.frames++;
      if (asked) seen.chained++;
    }
    asked = false;
    raf(tick);
  };
  raf(tick);
}

async function settle(page: Page, path: string) {
  await page.addInitScript(probe);
  await page.goto(path);
  await expect(page.locator('[aria-busy="true"][aria-label="Loading"]')).toHaveCount(0, { timeout: 20_000 });
  // first presses and lifts are drawn ahead once the page is calm; let them finish
  await page.waitForTimeout(5000);
}

interface Seen {
  commits: number;
  frames: number;
  chained: number;
  reads: number;
  on: boolean;
}

const start = (page: Page) =>
  page.evaluate(() =>
    Object.assign((window as unknown as { agentlabPerf: Seen }).agentlabPerf, {
      commits: 0,
      frames: 0,
      chained: 0,
      reads: 0,
      on: true,
    }),
  );
const stop = (page: Page) =>
  page.evaluate(() => {
    const s = (window as unknown as { agentlabPerf: Seen }).agentlabPerf;
    s.on = false;
    return { ...s };
  });

test('idle: no animation-frame loop, few renders, and the page itself is never filtered', async ({ page }, info) => {
  test.skip(info.project.name !== 'dark', 'once is enough');
  await settle(page, COMPANION);
  // a loop chains every frame, for good; a rehearsal or a count easing in stops, however slowly a loaded machine draws
  let s: Seen | undefined;
  await expect(async () => {
    await start(page);
    await page.waitForTimeout(3000);
    s = await stop(page);
    expect(s.chained / Math.max(1, s.frames), JSON.stringify(s)).toBeLessThan(0.2);
  }).toPass({ timeout: 45_000 });
  if (!s) throw new Error('nothing was measured');
  // polls, clocks and counters: about one a second; a render per frame would be sixty
  expect(s.commits / 3, JSON.stringify(s)).toBeLessThan(5);
  // Chromium bends what's behind glass at the glass's own size: a filter on the whole page redraws all of it per frame
  await page.mouse.wheel(0, 600);
  await page.waitForTimeout(500);
  expect(await page.locator('main').evaluate((m) => getComputedStyle(m).filter)).toBe('none');
});

test('a slowed phone scrolling the companion page reads its layout back only a little each frame @phone', async ({
  browser,
}, info) => {
  test.skip(info.project.name !== 'phone-dark', 'once is enough');
  // Safari's user agent, so the glass takes the paths it takes on an iPhone
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent: IPHONE,
    colorScheme: 'dark',
  });
  const page = await context.newPage();
  await settle(page, COMPANION);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await start(page);
  const gaps = await page.evaluate(
    () =>
      new Promise<number[]>((resolve) => {
        const times: number[] = [];
        const max = Math.min(2000, document.documentElement.scrollHeight - innerHeight);
        const step = (t: number) => {
          times.push(t);
          if (scrollY < max - 1 && times.length < 200) {
            scrollBy(0, 16);
            requestAnimationFrame(step);
          } else resolve(times.slice(1).map((x, i) => x - (times[i] ?? x)));
        };
        requestAnimationFrame(step);
      }),
  );
  const s = await stop(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await context.close();
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)] ?? 0;
  // a count, not a time, so a loaded machine doesn't fail it
  expect(s.reads / Math.max(1, gaps.length), JSON.stringify({ ...s, median })).toBeLessThan(READS);
  // and no frame stalls outright (wall time: kept loose for a loaded machine)
  expect(median, JSON.stringify(gaps.slice(-10))).toBeLessThan(1000);
});
