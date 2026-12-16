import { expect, test, type Page } from '@playwright/test';

// The design system's gallery (/design, DESIGN.md) as pictures: a change to any token or part shows up here.
// The clock stands still and motion is off, so a picture changes only when the design does.

const SHOT = {
  animations: 'disabled',
  maxDiffPixelRatio: 0.01,
  stylePath: new URL('design.css', import.meta.url).pathname,
} as const;

async function gallery(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.clock.install({ time: new Date('2026-06-01T09:00:00Z') });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/design');
  await expect(page.getByRole('heading', { name: 'Design system', level: 1 })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return errors;
}

const SECTIONS = [
  'Colour',
  'Type',
  'Space, radius, motion',
  'Buttons',
  'Small pieces',
  'Lists and settings',
  'Cards',
  'Feedback',
];

for (const section of SECTIONS) {
  test(`the gallery's ${section} @phone`, async ({ page }) => {
    const errors = await gallery(page);
    const part = page.getByRole('group', { name: section, exact: true });
    await part.scrollIntoViewIfNeeded();
    await expect(part).toHaveScreenshot(`${section.toLowerCase().replaceAll(/\W+/g, '-')}.png`, SHOT);
    expect(errors).toEqual([]);
  });
}

test('the whole gallery on a desktop', async ({ page }) => {
  const errors = await gallery(page);
  await expect(page).toHaveScreenshot('gallery.png', { ...SHOT, fullPage: true });
  expect(errors).toEqual([]);
});
