import { AxeBuilder } from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { guard, SCREENS, settled, shotName, shots } from '#tests/web/support/e2e.ts';

// What holds on every screen: it loads, it never links to itself, nothing is clipped or scrolls sideways, and axe
// finds nothing serious. Older addresses (bookmarks, pushes, links the hub sends) land on the page each became.

test('every screen loads without errors', async ({ page }, info) => {
  test.slow(); // every screen, on a loaded machine
  const errors = await guard(page);
  for (const path of SCREENS) {
    await page.goto(path);
    await settled(page);
    await expect(page.locator('h1'), path).toHaveCount(1);
    await expect(page.getByRole('heading', { name: /Not found|Can't reach/ }), path).toHaveCount(0);
    if (shots) await page.screenshot({ path: shotName(info, path), fullPage: true });
  }
  expect(errors).toEqual([]);
});

test('no link in the page goes to the page it is on @one-theme', async ({ page }) => {
  test.slow(); // every screen, on a loaded machine
  await guard(page);
  for (const path of SCREENS) {
    await page.goto(path);
    await settled(page);
    await expect(page.locator(`main a[href="${path}"]`), path).toHaveCount(0);
  }
});

// [old address, where it lands]: the classic hub's paths and #hashes, and the opt-in /next prefix
const MOVED: [string, RegExp][] = [
  ['/status', /\/system$/],
  ['/agents/admin/scout', /\/companions\/scout$/],
  ['/agents/admin/scout#cases', /\/companions\/scout\/cases$/],
  ['/agents/admin/scout#work', /\/companions\/scout$/],
  ['/agents/admin/scout#tasks', /\/companions\/scout\/history$/],
  ['/agents/admin/scout#sent', /\/companions\/scout\/sent$/],
  ['/agents/admin/scout#polls', /\/companions\/scout\/polls$/],
  ['/agents/admin/scout#settings', /\/companions\/scout\/settings$/],
  ['/agents/admin/scout#channels', /\/companions\/scout\/settings\/channels$/],
  ['/agents/admin/scout#logs', /\/companions\/scout\/settings\/diagnostics$/],
  ['/agents/sara/helper#secrets', /\/companions\/helper\/settings\/connection$/],
  ['/agents/admin/scout/pulls?pr=12', /\/companions\/scout\/pulls\?pr=12$/],
  ['/agents/admin/scout/settings/routing', /\/companions\/scout\/settings\/routing$/],
  ['/agents/admin/scout/channels', /\/companions\/scout\/settings\/channels$/],
  ['/next', /\/$/],
  ['/next/docket', /\/docket$/],
  ['/next/channels/scout/slack', /\/companions\/scout\/channels\/slack$/],
];

test('older addresses land on the page each became @one-theme', async ({ page }) => {
  await guard(page);
  for (const [from, to] of MOVED) {
    await page.goto(from);
    await expect(page, from).toHaveURL(to);
    await settled(page);
    await expect(page.getByRole('heading', { name: 'Not found' }), from).toHaveCount(0);
  }
});

// The k-th of n parts of the screens (every n-th one): a walk over all of them would be one shard's longest test.
const part = (k: number, n: number) => SCREENS.filter((_, i) => i % n === k);

// A control pushed past the edge of its card (clipped) or the screen can't be tapped; only deliberate scrollers may.
async function clippedControls(page: Page, screens: string[], also?: (path: string) => Promise<void>) {
  const found: string[] = [];
  for (const path of screens) {
    await page.goto(path);
    await settled(page);
    await also?.(path);
    const bad = await page.evaluate(() => {
      const out: string[] = [];
      const width = document.documentElement.clientWidth;
      for (const el of document.querySelectorAll<HTMLElement>('main a, main button')) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || el.closest('[hidden], [aria-hidden="true"]')) continue;
        let clip = { left: 0, right: width };
        let scroller = false;
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
          const ox = getComputedStyle(p).overflowX;
          if (ox === 'auto' || ox === 'scroll') {
            scroller = true;
            break;
          }
          if (ox === 'hidden' || ox === 'clip') {
            const b = p.getBoundingClientRect();
            clip = { left: Math.max(clip.left, b.left), right: Math.min(clip.right, b.right) };
          }
        }
        if (!scroller && (r.left < clip.left - 1 || r.right > clip.right + 1))
          out.push(
            `${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') ?? el.textContent).trim().slice(0, 40)}"`,
          );
      }
      return out;
    });
    found.push(...bad.map((b) => `${path}: ${b}`));
  }
  return found;
}

test('every button and link sits fully inside the screen and its card', async ({ page }) => {
  test.slow(); // every screen, on a loaded machine
  await guard(page);
  expect(await clippedControls(page, SCREENS)).toEqual([]);
});

// 320: the width WCAG's reflow (1.4.10) is defined at; a phone layout never scrolls sideways
const SIDEWAYS = new Set([320, 390]);
for (const width of [320, 360, 390, 768])
  for (const k of [0, 1])
    test(`phone and tablet at ${width} (${k + 1} of 2): every button and link sits fully inside the screen and its card${
      SIDEWAYS.has(width) ? ', and nothing scrolls sideways' : ''
    } @phone`, async ({ page }, info) => {
      test.slow(); // every screen of the part, on a loaded machine
      await guard(page);
      await page.setViewportSize({ width, height: 844 });
      const wide: string[] = [];
      const clipped = await clippedControls(page, part(k, 2), async (path) => {
        if (!SIDEWAYS.has(width)) return;
        const by = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        if (by > 0) wide.push(`${path} at ${width}px: ${by}px too wide`);
        if (shots && width === 390) await page.screenshot({ path: shotName(info, path), fullPage: true });
      });
      expect(clipped, `${width}px`).toEqual([]);
      expect(wide).toEqual([]);
    });

// a quarter of the screens in each, run side by side: an axe pass per screen is the longest part
for (const k of [0, 1, 2, 3])
  test(`the screens (${k + 1} of 4) have no serious or critical accessibility problems @phone`, async ({ page }) => {
    test.setTimeout(240_000); // an axe pass per screen, on a loaded machine
    await guard(page);
    const found: string[] = [];
    for (const path of part(k, 4)) {
      await page.goto(path);
      await settled(page);
      // sheets and rows fade in: a half-faded one would fail contrast; looping marks (live dots) never end
      await page.waitForFunction(
        () =>
          !document.querySelector('[data-starting-style], [data-ending-style]') &&
          document
            .getAnimations()
            .every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().iterations === Infinity),
        undefined,
        { polling: 100 },
      );
      const { violations } = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      for (const v of violations.filter((x) => x.impact === 'serious' || x.impact === 'critical'))
        found.push(
          `${path}: ${v.id} (${v.impact}) ${v.nodes
            .map((n) => n.target.join(' '))
            .slice(0, 3)
            .join(', ')}`,
        );
    }
    expect(found).toEqual([]);
  });

test('the theme and its colours resolve: a status is coloured, the current place is marked', async ({ page }, info) => {
  await guard(page);
  await page.goto('/agents');
  await settled(page);
  const dark = info.project.name.includes('dark');
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(bg).not.toBe('rgba(0, 0, 0, 0)');
  // the body is dark in the dark projects and light in the light ones
  const lum = await page.evaluate(() => {
    const [r = 0, g = 0, b = 0] = (getComputedStyle(document.body).backgroundColor.match(/\d+/g) ?? []).map(Number);
    return (r + g + b) / 3;
  });
  expect(lum < 128).toBe(dark);
  const places = info.project.name.startsWith('phone')
    ? page.getByRole('navigation', { name: 'Places' }).getByRole('tab', { name: 'Agents' })
    : page.getByRole('complementary', { name: 'Main' }).getByRole('link', { name: 'Agents' });
  await expect(places).toHaveAttribute(
    info.project.name.startsWith('phone') ? 'aria-selected' : 'aria-current',
    /true|page/,
  );
});
