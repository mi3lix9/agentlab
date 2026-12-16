import { defineConfig } from '@playwright/test';

const desktop = { viewport: { width: 1400, height: 1000 } };
const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
// A hub per worker (apps/web/test.sh browser starts them): tests change what a hub shows (display, presenting, the
// Docket board). Each worker process loads this file with its own TEST_PARALLEL_INDEX.
const hubs = (process.env.BASE_URL || 'http://127.0.0.1:7189').split(',');
const hub = hubs[Number(process.env.TEST_PARALLEL_INDEX ?? 0)] ?? hubs[0];
// @one-theme: requests, URLs and text, which no theme changes, run in the dark projects only (in both for SHOTS)
const oneTheme = process.env.SHOTS ? [] : [/@one-theme/];

export default defineConfig({
  // each feature's browser tests, tests/web/<feature>/e2e (its unit tests beside them are Vitest's)
  testDir: '.',
  testMatch: '**/e2e/*.spec.ts',
  timeout: 60_000,
  expect: { timeout: 10_000 }, // agents share the machine; 5s is too tight under their load
  workers: hubs.length,
  fullyParallel: true,
  reporter: [['list']],
  outputDir: '/tmp/test-results',
  // the hub's service worker would take requests past page.route: only its own test lets it run
  use: { baseURL: hub, screenshot: 'only-on-failure', serviceWorkers: 'block' },
  // the phones first: their every-screen walks are the longest tests, so they start while the short ones fill in
  projects: [
    { name: 'phone-dark', use: { ...phone, colorScheme: 'dark' }, grep: /@phone/ },
    { name: 'phone-light', use: { ...phone, colorScheme: 'light' }, grep: /@phone/, grepInvert: oneTheme },
    // iOS's engine for what the keyboard moves (the sheets, their docks, the chrome that steps aside) and for taps
    { name: 'phone-webkit', use: { ...phone, browserName: 'webkit', colorScheme: 'light' }, grep: /@keyboard|@webkit/ },
    { name: 'dark', use: { ...desktop, colorScheme: 'dark' }, grepInvert: /@phone/ },
    { name: 'light', use: { ...desktop, colorScheme: 'light' }, grepInvert: [/@phone/, ...oneTheme] },
  ],
});
