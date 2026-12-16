#!/usr/bin/env bun
// Phone performance harness for the hub: frame times during gestures, taps mid-animation, glass on screen, cold
// loads and the static JS a route needs. Config-driven (see README.md); writes <out>.json and <out>.md.
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { gzipSync, constants as zc } from 'node:zlib';
import path from 'node:path';
import type { Browser, BrowserContextOptions, BrowserType, CDPSession, Page } from '@playwright/test';

// ---------- config ----------
interface Effect {
  url?: string;
  selected?: boolean;
  visible?: string;
  gone?: string;
}

type Close = string | { selector: string } | { key: string };

interface SheetParts {
  trigger: string;
  sheet: string;
  close: Close;
  openMs?: number;
  closeMs?: number;
}

interface SheetGesture extends SheetParts {
  type: 'sheet';
  name: string;
}

interface TabsGesture {
  type: 'tabs';
  name: string;
  tabs: string;
  order?: number[];
  dwellMs?: number;
}

interface ScrollGesture {
  type: 'scroll';
  name: string;
  scroller?: string;
  distance?: number;
  speed?: number;
}

interface TapGesture extends SheetParts {
  type: 'tap';
  name: string;
  during?: 'open' | 'close';
  delayMs?: number;
  target: string;
  effect: Effect[];
}

type Gesture = SheetGesture | TabsGesture | ScrollGesture | TapGesture;

interface Route {
  path: string;
  load?: boolean;
  gestures?: Gesture[];
}

interface Config {
  name?: string;
  runs?: number;
  loadRuns?: number;
  viewport?: { width: number; height: number };
  colorScheme?: 'light' | 'dark' | 'no-preference';
  ready?: { waitFor?: string; waitGone?: string };
  settleMs?: number;
  scrollEdge?: string;
  routes: Route[];
}

function isConfig(value: unknown): value is Config {
  return typeof value === 'object' && value !== null && 'routes' in value && Array.isArray(value.routes);
}

// ---------- results ----------
type Value = number | boolean | string | string[] | null | undefined;
// one run of a gesture or a load
type Run = Record<string, Value>;
// what a gesture or a load reports: merged runs plus their details
type Summary = Record<string, unknown>;

interface Census {
  backdrop: number;
  backdropMounted: number;
  backdropKinds: string[];
  edgeBands: number;
  edgeBandsMounted: number;
  webglCanvases: number;
  webglCanvasesMounted: number;
}

interface RouteGestures {
  gestures: Record<string, Summary>;
  glass: Census;
  glassScrolled?: Census;
  glassSheetOpen?: Record<string, Census | { error: string }>;
}

interface BundleRoute {
  files: number;
  lazyFiles: string[];
  rawKB: number | null;
  gzipKB: number | null;
}

interface Bundle {
  dist: string;
  entryFiles: number;
  entryRawKB: number | null;
  entryGzipKB: number | null;
  totalJsFiles: number;
  routes: Record<string, BundleRoute>;
}

interface Result {
  config: string;
  base: string;
  date: string;
  runs: number;
  note: string;
  gestures?: Record<string, Record<string, RouteGestures>>;
  loads?: Record<string, Record<string, Summary>>;
  bundle?: Bundle;
  seconds?: number;
}

// ---------- in-page probe types ----------
interface FrameRecord {
  deltas: number[];
  longtasks: number;
  longtaskMs: number;
  ms: number;
}

interface EventEntry {
  name: string;
  start: number;
  duration: number;
  processing: number;
  delay: number;
  interactionId: number;
}

interface TapState {
  begin: number | null;
  tap: number | null;
  hit: boolean | null;
  hitEl: string | null;
  effectAt: number | null;
  paintedAt: number | null;
  off: () => void;
}

interface Probe {
  recording: boolean;
  times: number[];
  longtasks: { start: number; dur: number }[];
  events: EventEntry[];
  lcp: { time: number; size: number; el: string | null } | null;
  fcp: number | null;
  from: number;
  tapState: TapState | null;
  start: () => void;
  stop: () => FrameRecord;
  armTap: (targetSel: string, effect: Effect[]) => void;
}

declare global {
  interface Window {
    perfProbe: Probe;
  }
}

// ---------- arguments ----------
const argv = process.argv.slice(2);
const args: Record<string, string | true> = {};
argv.forEach((a, i) => {
  const next = argv[i + 1];
  if (a.startsWith('--')) args[a.slice(2)] = next && !next.startsWith('--') ? next : true;
});
if (!args.config || !args.base || !args.out) {
  process.stderr.write(
    'usage: bun measure.ts --base URL --config FILE.json --out PREFIX [--runs 3] [--browsers chromium,webkit]\n' +
      '       [--parts gestures,load] [--load-runs 3] [--dist DIR] [--routes /a,/b]\n',
  );
  process.exit(2);
}
const configFile = String(args.config);
const out = String(args.out);
const base = String(args.base).replace(/\/$/, '');
const parsed: unknown = JSON.parse(readFileSync(configFile, 'utf8'));
if (!isConfig(parsed)) throw new Error(`${configFile} has no routes`);
const config = parsed;
const runs = Number(args.runs ?? config.runs ?? 3);
const loadRuns = Number(args['load-runs'] ?? config.loadRuns ?? runs);
const browsers = String(args.browsers ?? 'chromium,webkit').split(',');
const parts = String(args.parts ?? 'gestures,load').split(',');
const onlyRoutes = args.routes ? String(args.routes).split(',') : null;
const routes = config.routes.filter((r) => !onlyRoutes || onlyRoutes.includes(r.path));

// playwright from the working directory (or PW_DIR), so the repo needs no node_modules here
interface Playwright {
  chromium: BrowserType;
  webkit: BrowserType;
}

function isPlaywright(value: unknown): value is Playwright {
  return typeof value === 'object' && value !== null && 'chromium' in value && 'webkit' in value;
}

const req = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'));
const playwright: unknown = await import(req.resolve('playwright'));
if (!isPlaywright(playwright)) throw new Error('playwright has no chromium or webkit');
const { chromium, webkit } = playwright;

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const VIEWPORT = config.viewport ?? { width: 390, height: 844 };
const PHONE: BrowserContextOptions = {
  viewport: VIEWPORT,
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
  userAgent: IPHONE,
  colorScheme: config.colorScheme ?? 'light',
  serviceWorkers: 'block',
};
const CPU = 4;
const NETWORKS = {
  slow4g: { latency: 150, downloadThroughput: Math.trunc(1.6e6 / 8), uploadThroughput: Math.trunc(750e3 / 8) },
  fast4g: { latency: 40, downloadThroughput: Math.trunc(9e6 / 8), uploadThroughput: Math.trunc(1.5e6 / 8) },
};

// ---------- small helpers ----------
const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
const round = (x: number | null | undefined, d = 1) =>
  x === null || x === undefined || Number.isNaN(x) ? null : Math.round(x * 10 ** d) / 10 ** d;
const median = (xs: Value[]) => {
  const v = xs.filter((x): x is number => typeof x === 'number' && !Number.isNaN(x)).toSorted((a, b) => a - b);
  const m = v.length >> 1;
  const upper = v[m];
  const lower = v[m - 1];
  if (upper === undefined) return null;
  if (v.length % 2 === 1 || lower === undefined) return upper;
  return (lower + upper) / 2;
};
const pct = (xs: number[], p: number) => {
  const v = xs.toSorted((a, b) => a - b);
  return v[Math.min(v.length - 1, Math.ceil((p / 100) * v.length) - 1)] ?? null;
};
const gz = (buf: Buffer) => gzipSync(buf, { level: zc.Z_BEST_COMPRESSION }).length;
const log = (...a: (string | number)[]) => process.stderr.write(`[perf] ${a.join(' ')}\n`);
const errorLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0] ?? '';
const num = (x: unknown) => (typeof x === 'number' ? x : null);
const without = (run: Run, keys: string[]): Run =>
  Object.fromEntries(Object.entries(run).filter(([k]) => !keys.includes(k)));

function frameStats(deltas: number[]): Run {
  if (!deltas.length) return { frames: 0 };
  const mean = deltas.reduce((a, b) => a + b, 0) / deltas.length;
  return {
    frames: deltas.length,
    mean: round(mean),
    p95: round(pct(deltas, 95)),
    max: round(Math.max(...deltas)),
    over16: round((100 * deltas.filter((d) => d > 16.7).length) / deltas.length),
    // rAF times jitter to 16.8 on a steady 60 Hz; over 25 ms is a frame actually missed
    over25: round((100 * deltas.filter((d) => d > 25).length) / deltas.length),
  };
}

// median of every numeric field across runs; counts of booleans as "k/n"
function mergeRuns(list: Run[]): Summary {
  const merged: Summary = { runs: list.length };
  const keys = new Set(list.flatMap((r) => Object.keys(r)));
  for (const k of keys) {
    const vals = list.map((r) => r[k]);
    if (vals.every((v) => typeof v === 'number' || v === null || v === undefined)) merged[k] = round(median(vals));
    else if (vals.every((v) => typeof v === 'boolean')) merged[k] = `${vals.filter(Boolean).length}/${vals.length}`;
    else merged[k] = vals;
  }
  return merged;
}

// ---------- in-page probe (init script) ----------
function probe() {
  const P: Probe = {
    recording: false,
    times: [],
    longtasks: [],
    events: [],
    lcp: null,
    fcp: null,
    from: 0,
    tapState: null,
    start: () => {
      P.times = [];
      P.from = performance.now();
      P.recording = true;
      const tick = (t: number) => {
        if (!P.recording) return;
        P.times.push(t);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    },
    stop: () => {
      P.recording = false;
      const to = performance.now();
      const deltas = P.times.slice(1).map((t, i) => t - (P.times[i] ?? t));
      const lt = P.longtasks.filter((e) => e.start >= P.from && e.start <= to);
      return { deltas, longtasks: lt.length, longtaskMs: lt.reduce((a, e) => a + e.dur, 0), ms: to - P.from };
    },
    // the tap test: the first pointerdown/keydown after arming starts the animation, the next pointerdown is the tap
    armTap: (targetSel, effect) => {
      const ok = () => {
        const t = document.querySelector<HTMLElement>(targetSel);
        for (const e of effect) {
          if (e.url && location.pathname === e.url) return true;
          if (e.selected && t && (t.getAttribute('aria-selected') === 'true' || t.dataset.selected !== undefined))
            return true;
          if (e.visible) {
            const v = document.querySelector(e.visible);
            if (v?.getClientRects().length && getComputedStyle(v).visibility !== 'hidden') return true;
          }
          if (e.gone && !document.querySelector(e.gone)) return true;
        }
        return false;
      };
      const onDown = (ev: Event) => {
        if (s.begin === null) {
          s.begin = ev.timeStamp;
          return;
        }
        if (s.tap !== null) return;
        const tap = ev.timeStamp;
        s.tap = tap;
        const t = document.querySelector(targetSel);
        const h = ev.target instanceof Element ? ev.target : null;
        s.hit = !!t && !!h && t.contains(h);
        const label = h?.getAttribute('aria-label');
        const role = h?.getAttribute('role');
        s.hitEl = h
          ? `${h.tagName.toLowerCase()}${label ? `[aria-label="${label}"]` : ''}${role ? `[role=${role}]` : ''}`
          : null;
        const watch = (ft: number) => {
          if (s.effectAt === null) {
            if (ok()) s.effectAt = ft;
            else if (performance.now() - tap > 3000) return;
            requestAnimationFrame(watch);
          } else s.paintedAt ??= ft;
        };
        requestAnimationFrame(watch);
      };
      const s: TapState = {
        begin: null,
        tap: null,
        hit: null,
        hitEl: null,
        effectAt: null,
        paintedAt: null,
        off: () => {
          removeEventListener('pointerdown', onDown, { capture: true });
          removeEventListener('keydown', onDown, { capture: true });
        },
      };
      P.tapState = s;
      addEventListener('pointerdown', onDown, { capture: true });
      addEventListener('keydown', onDown, { capture: true });
    },
  };
  window.perfProbe = P;
  try {
    new PerformanceObserver((l) => {
      P.longtasks.push(...l.getEntries().map((e) => ({ start: e.startTime, dur: e.duration })));
    }).observe({ type: 'longtask', buffered: true });
  } catch {
    // no Long Tasks API in this engine
  }
  try {
    // durationThreshold is not in TypeScript's PerformanceObserverInit yet
    const eventInit = { type: 'event', buffered: true, durationThreshold: 16 };
    new PerformanceObserver((l) => {
      P.events.push(
        ...l
          .getEntries()
          .filter((e) => e instanceof PerformanceEventTiming)
          .map((e) => ({
            name: e.name,
            start: e.startTime,
            duration: e.duration,
            processing: e.processingEnd - e.processingStart,
            delay: e.processingStart - e.startTime,
            interactionId: e.interactionId,
          })),
      );
    }).observe(eventInit);
  } catch {
    // no Event Timing in this engine
  }
  try {
    new PerformanceObserver((l) => {
      const last = l.getEntries().at(-1);
      if (last instanceof LargestContentfulPaint)
        P.lcp = { time: last.startTime, size: last.size, el: last.element?.tagName ?? null };
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {
    // no LCP in this engine
  }
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) if (e.name === 'first-contentful-paint') P.fcp = e.startTime;
    }).observe({ type: 'paint', buffered: true });
  } catch {
    // no paint timing in this engine
  }
}

// ---------- glass census ----------
function census(edgeSel: string | null): Census {
  const vis = (e: Element) => {
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth)
      return false;
    let op = 1;
    for (let x: Element | null = e; x; x = x.parentElement) {
      const s = getComputedStyle(x);
      if (s.display === 'none' || (x === e && s.visibility === 'hidden')) return false;
      op *= Number(s.opacity);
    }
    return op > 0.01;
  };
  const bf = (e: Element) => {
    const s = getComputedStyle(e);
    const v = s.backdropFilter || s.getPropertyValue('-webkit-backdrop-filter');
    return !!v && v !== 'none' ? v : null;
  };
  const isEdge = (e: Element) => {
    if (edgeSel) return !!e.closest(edgeSel);
    const p = e.parentElement;
    if (p?.getAttribute('aria-hidden') !== 'true' || getComputedStyle(p).position !== 'fixed') return false;
    return [...p.children].filter(bf).length >= 2;
  };
  const all = [...document.querySelectorAll('*')].filter(bf);
  const edge = all.filter(isEdge);
  const rest = all.filter((e) => !isEdge(e));
  const canvases = [...document.querySelectorAll('canvas')].filter((c) =>
    c.closest('.lg-glass, [data-drawn], .lg-drawn'),
  );
  const describe = (e: Element) => {
    // an SVG element's className is an SVGAnimatedString
    const className: unknown = e.className;
    return (
      (className && typeof className === 'string' ? className.split(' ').find((c) => c.startsWith('lg-')) : null) ??
      e.tagName.toLowerCase()
    );
  };
  return {
    backdrop: rest.filter(vis).length,
    backdropMounted: rest.length,
    backdropKinds: rest.filter(vis).map(describe),
    edgeBands: edge.filter(vis).length,
    edgeBandsMounted: edge.length,
    webglCanvases: canvases.filter(vis).length,
    webglCanvasesMounted: canvases.length,
  };
}

// ---------- page actions ----------
async function ready(page: Page) {
  const r = config.ready ?? {};
  if (r.waitFor) await page.locator(r.waitFor).first().waitFor({ state: 'visible', timeout: 30_000 });
  if (r.waitGone)
    await page
      .locator(r.waitGone)
      .first()
      .waitFor({ state: 'detached', timeout: 30_000 })
      .catch(() => undefined);
}

async function center(page: Page, sel: string) {
  // the one on screen: a layout can keep a hidden twin (the desktop bar's button) in the page
  const box = await page.locator(sel).filter({ visible: true }).first().boundingBox();
  if (!box) throw new Error(`no box for ${sel}`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function tapSel(page: Page, sel: string) {
  const { x, y } = await center(page, sel);
  await page.touchscreen.tap(x, y);
}

async function closeSheet(page: Page, g: SheetParts) {
  if (typeof g.close === 'object' && 'key' in g.close) {
    await page.keyboard.press(g.close.key);
    return;
  }
  await tapSel(page, typeof g.close === 'string' ? g.close : g.close.selector);
}

async function openSheet(page: Page, g: SheetParts) {
  await tapSel(page, g.trigger);
  await page.locator(g.sheet).first().waitFor({ state: 'visible', timeout: 10_000 });
}

const record = {
  start: (page: Page) =>
    page.evaluate(() => {
      window.perfProbe.start();
    }),
  stop: async (page: Page, engine: string) => {
    const r = await page.evaluate(() => window.perfProbe.stop());
    const s = frameStats(r.deltas);
    if (engine === 'chromium') return { ...s, longtasks: r.longtasks, longtaskMs: round(r.longtaskMs) };
    return { ...s, gaps50: r.deltas.filter((d) => d > 50).length };
  },
};

async function gestureSheet(page: Page, g: SheetGesture, engine: string) {
  await record.start(page);
  await openSheet(page, g);
  await sleep(g.openMs ?? 900);
  await closeSheet(page, g);
  await page
    .locator(g.sheet)
    .first()
    .waitFor({ state: 'hidden', timeout: 10_000 })
    .catch(() => undefined);
  await sleep(g.closeMs ?? 900);
  return record.stop(page, engine);
}

async function gestureTabs(page: Page, g: TabsGesture, engine: string) {
  const n = await page.locator(g.tabs).count();
  const order = g.order ?? [...Array.from({ length: n }, (_, i) => i).slice(1), 0];
  await record.start(page);
  for (const i of order) {
    const { x, y } = await center(page, `${g.tabs} >> nth=${i}`);
    await page.touchscreen.tap(x, y);
    await sleep(g.dwellMs ?? 1000);
  }
  return record.stop(page, engine);
}

async function gestureScroll(page: Page, g: ScrollGesture, engine: string, cdp: CDPSession | null): Promise<Run> {
  const sel = g.scroller ?? 'window';
  const room = await page.evaluate((scroller) => {
    const el = scroller === 'window' ? document.scrollingElement : document.querySelector(scroller);
    if (!el) throw new Error(`no scroller ${scroller}`);
    el.scrollTop = 0;
    return el.scrollHeight - el.clientHeight;
  }, sel);
  const distance = Math.min(g.distance ?? 1500, room);
  if (distance < 100) return { skipped: `only ${room}px to scroll` };
  await sleep(400);
  const at =
    sel === 'window'
      ? { x: VIEWPORT.width / 2, y: VIEWPORT.height * 0.6 }
      : await page.evaluate((scroller) => {
          const box = document.querySelector(scroller);
          if (!box) throw new Error(`no scroller ${scroller}`);
          const r = box.getBoundingClientRect();
          const top = Math.max(0, r.top);
          const bottom = Math.min(innerHeight, r.bottom);
          return { x: r.left + r.width / 2, y: top + (bottom - top) * 0.6 };
        }, sel);
  await record.start(page);
  if (cdp) {
    // a finger: touch-sourced gesture down the list, then back up
    for (const dir of [-1, 1])
      await cdp.send('Input.synthesizeScrollGesture', {
        x: Math.round(at.x),
        y: Math.round(at.y),
        yDistance: dir * distance,
        speed: g.speed ?? 1200,
        gestureSourceType: 'touch',
        preventFling: false,
      });
  } else {
    // WebKit has no synthetic touch scroll and Playwright refuses mouse.wheel in mobile WebKit: script scrolls 40 px a frame
    await page.evaluate(
      ({ scroller, length }) =>
        new Promise<void>((resolve) => {
          const el = scroller === 'window' ? document.scrollingElement : document.querySelector(scroller);
          if (!el) throw new Error(`no scroller ${scroller}`);
          let moved = 0;
          let dir = 1;
          const until = performance.now() + 10_000; // headless WebKit can draw glass at ~2 fps; cap the run
          const step = () => {
            el.scrollTop += dir * 40;
            moved += 40;
            if (performance.now() > until) {
              resolve();
              return;
            }
            if (moved >= length) {
              if (dir < 0) {
                resolve();
                return;
              }
              dir = -1;
              moved = 0;
            }
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        }),
      { scroller: sel, length: distance },
    );
  }
  await sleep(500);
  return record.stop(page, engine);
}

async function gestureTap(page: Page, g: TapGesture, engine: string) {
  // where the target sits before the sheet covers it: tap there even if it is moving or hidden mid-animation
  const where = await center(page, g.target);
  const startPath = await page.evaluate(() => location.pathname);
  if (g.during !== 'open') {
    await openSheet(page, g);
    await sleep(g.openMs ?? 900);
  }
  await page.evaluate(
    ({ t, e }) => {
      window.perfProbe.armTap(t, e);
    },
    { t: g.target, e: g.effect },
  );
  const t0 = Date.now();
  await (g.during === 'open' ? tapSel(page, g.trigger) : closeSheet(page, g));
  const wait = (g.delayMs ?? 80) - (Date.now() - t0);
  if (wait > 0) await sleep(wait);
  await page.touchscreen.tap(where.x, where.y);
  await sleep(3200);
  const s = await page.evaluate(() => {
    const state = window.perfProbe.tapState;
    if (!state) throw new Error('tap was not armed');
    state.off();
    const tap = state.tap;
    const ev = window.perfProbe.events.filter((e) => tap !== null && e.start >= tap - 2 && e.start <= tap + 1000);
    return { ...state, ev };
  });
  const tapAt = s.tap;
  const result: Run = {
    tapAfterStartMs: s.begin !== null && tapAt !== null ? round(tapAt - s.begin) : null,
    hitTarget: s.hit === true,
    hitEl: s.hitEl,
    swallowed: s.effectAt === null,
    effectFrameMs: s.effectAt !== null && tapAt !== null ? round(s.effectAt - tapAt) : null,
    paintedMs: s.paintedAt !== null && tapAt !== null ? round(s.paintedAt - tapAt) : null,
  };
  if (engine === 'chromium') {
    const pe = s.ev.filter((e) => /pointer|touch|click/.test(e.name));
    result.eventTimingMaxDuration = pe.length ? Math.max(...pe.map((e) => e.duration)) : null; // null: all under 16 ms
    result.eventTimingMaxProcessing = pe.length ? round(Math.max(...pe.map((e) => e.processing))) : null;
    result.eventTimingMaxDelay = pe.length ? round(Math.max(...pe.map((e) => e.delay))) : null;
    result.eventTimingEntries = pe.map((e) => `${e.name}:${round(e.duration, 0)}`).join(' ');
  }
  // back where it began for the next run
  if ((await page.evaluate(() => location.pathname)) !== startPath) await gotoRoute(page, startPath);
  else if (
    await page
      .locator(g.sheet)
      .first()
      .isVisible()
      .catch(() => false)
  )
    await closeSheet(page, g).catch(() => undefined);
  return result;
}

function runGesture(page: Page, g: Gesture, engine: string, cdp: CDPSession | null): Promise<Run> {
  switch (g.type) {
    case 'sheet':
      return gestureSheet(page, g, engine);
    case 'tabs':
      return gestureTabs(page, g, engine);
    case 'scroll':
      return gestureScroll(page, g, engine, cdp);
    case 'tap':
      return gestureTap(page, g, engine);
  }
}

async function gotoRoute(page: Page, path: string) {
  await page.goto(base + path, { waitUntil: 'load', timeout: 60_000 });
  await ready(page);
  await sleep(config.settleMs ?? 2500);
}

// ---------- gestures pass ----------
async function setThrottle(cdp: CDPSession | null, rate: number) {
  if (cdp) await cdp.send('Emulation.setCPUThrottlingRate', { rate });
}

async function measureGesture(
  page: Page,
  route: Route,
  g: Gesture,
  engine: string,
  cdp: CDPSession | null,
  r: RouteGestures,
) {
  const list: Run[] = [];
  for (let i = 0; i < runs; i++) {
    try {
      if (g.type === 'tabs' || g.type === 'tap' || i > 0) {
        await setThrottle(cdp, 1);
        await gotoRoute(page, route.path);
        await setThrottle(cdp, CPU);
      }
      const run = await runGesture(page, g, engine, cdp);
      list.push(run);
      if (g.type === 'scroll' && i === 0 && !run.skipped) {
        // glass with the page scrolled a little: the top scroll edge shows
        await page.evaluate((scroller) => {
          const el = !scroller || scroller === 'window' ? document.scrollingElement : document.querySelector(scroller);
          if (!el) throw new Error(`no scroller ${scroller}`);
          el.scrollTop = 300;
        }, g.scroller ?? null);
        await sleep(600);
        r.glassScrolled = await page.evaluate(census, config.scrollEdge ?? null);
      }
    } catch (e) {
      list.push({ error: errorLine(e) });
    }
  }
  if (g.type === 'sheet') {
    // glass with the sheet open, counted outside the recorded runs
    try {
      await openSheet(page, g);
      await sleep(g.openMs ?? 900);
      (r.glassSheetOpen ??= {})[g.name] = await page.evaluate(census, config.scrollEdge ?? null);
      await closeSheet(page, g);
      await sleep(g.closeMs ?? 900);
    } catch (e) {
      (r.glassSheetOpen ??= {})[g.name] = { error: errorLine(e) };
    }
  }
  const ok = list.filter((x) => !x.error && !x.skipped);
  r.gestures[g.name] = ok.length
    ? { type: g.type, ...mergeRuns(ok.map((run) => without(run, ['hitEl', 'eventTimingEntries']))), detail: list }
    : { type: g.type, error: list[0]?.error ?? list[0]?.skipped, detail: list };
}

async function gestures(engine: string) {
  const type = engine === 'chromium' ? chromium : webkit;
  const browser = await type.launch(engine === 'chromium' ? { channel: 'chromium' } : {});
  const context = await browser.newContext(PHONE);
  await context.addInitScript(probe);
  const page = await context.newPage();
  const cdp = engine === 'chromium' ? await context.newCDPSession(page) : null;
  const byRoute: Record<string, RouteGestures> = {};
  for (const route of routes) {
    log(engine, route.path);
    await gotoRoute(page, route.path);
    await setThrottle(cdp, CPU);
    const r: RouteGestures = { gestures: {}, glass: await page.evaluate(census, config.scrollEdge ?? null) };
    byRoute[route.path] = r;
    for (const g of route.gestures ?? []) await measureGesture(page, route, g, engine, cdp, r);
    await setThrottle(cdp, 1);
  }
  await browser.close();
  return byRoute;
}

// ---------- cold loads (Chromium) ----------
interface ScriptFile {
  url: string;
  encoding: string | null;
  encoded?: number;
}

interface ScriptBody {
  url: string;
  raw: number;
  gzip: number;
}

async function loadOnce(browser: Browser, route: Route, cond: (typeof NETWORKS)['slow4g']) {
  const context = await browser.newContext(PHONE);
  await context.addInitScript(probe);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.emulateNetworkConditions', { offline: false, ...cond });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
  const scripts = new Map<string, ScriptFile>();
  cdp.on('Network.responseReceived', (e) => {
    if (e.type === 'Script')
      scripts.set(e.requestId, {
        url: e.response.url,
        encoding: e.response.headers['content-encoding'] ?? e.response.headers['Content-Encoding'] ?? null,
      });
  });
  cdp.on('Network.loadingFinished', (e) => {
    const s = scripts.get(e.requestId);
    if (s) s.encoded = e.encodedDataLength;
  });
  const bodies: Promise<ScriptBody | null>[] = [];
  page.on('response', (res) => {
    if (res.request().resourceType() === 'script')
      bodies.push(
        res
          .body()
          .then((b) => ({ url: res.url(), raw: b.length, gzip: gz(b) }))
          .catch(() => null),
      );
  });
  const t0 = Date.now();
  let run: Run;
  try {
    await page.goto(base + route.path, { waitUntil: 'load', timeout: 90_000 });
    const loadMs = Date.now() - t0;
    await ready(page);
    const readyMs = Date.now() - t0;
    await sleep(1500);
    const p = await page.evaluate(() => ({ lcp: window.perfProbe.lcp, fcp: window.perfProbe.fcp }));
    const b = (await Promise.all(bodies)).filter((x) => x !== null);
    const files = [...scripts.values()];
    run = {
      lcp: p.lcp?.time ?? null,
      lcpEl: p.lcp?.el ?? null,
      fcp: p.fcp,
      loadEventMs: loadMs,
      readyMs,
      jsFiles: files.length,
      jsEncodedKB: files.reduce((a, f) => a + (f.encoded ?? 0), 0) / 1024,
      jsRawKB: b.reduce((a, f) => a + f.raw, 0) / 1024,
      jsGzipKB: b.reduce((a, f) => a + f.gzip, 0) / 1024,
      contentEncoding: [...new Set(files.map((f) => f.encoding))].join(','),
      scripts: files.map((f) => new URL(f.url).pathname),
    };
  } catch (e) {
    run = { error: errorLine(e) };
  }
  await context.close();
  return run;
}

async function loads() {
  const browser = await chromium.launch({ channel: 'chromium' });
  const byRoute: Record<string, Record<string, Summary>> = {};
  for (const route of routes.filter((r) => r.load !== false)) {
    const byNet: Record<string, Summary> = {};
    byRoute[route.path] = byNet;
    for (const [net, cond] of Object.entries(NETWORKS)) {
      const list: Run[] = [];
      for (let i = 0; i < loadRuns; i++) {
        log('load', route.path, net, i + 1);
        list.push(await loadOnce(browser, route, cond));
      }
      const ok = list.filter((x) => !x.error);
      const first = ok[0];
      byNet[net] = first
        ? {
            ...mergeRuns(ok.map((run) => without(run, ['lcpEl', 'contentEncoding', 'scripts']))),
            lcpEl: first.lcpEl,
            contentEncoding: first.contentEncoding,
            scripts: first.scripts,
          }
        : { error: list[0]?.error };
    }
  }
  await browser.close();
  return byRoute;
}

// ---------- static bundle ----------
const captures = (text: string, re: RegExp) => [...text.matchAll(re)].flatMap((m) => m[1] ?? []);
const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : []);

function bundle(dist: string, loadOut: Result['loads']): Bundle {
  const html = readFileSync(path.join(dist, 'index.html'), 'utf8');
  const refs = [
    ...captures(html, /<script[^>]*type="module"[^>]*src="([^"]+)"/g),
    ...captures(html, /<link[^>]*rel="modulepreload"[^>]*href="([^"]+)"/g),
  ].map((p) => p.replace(/^\//, ''));
  const size = (rel: string) => {
    const f = path.join(dist, rel);
    if (!existsSync(f)) return null;
    const buf = readFileSync(f);
    return { raw: buf.length, gzip: gz(buf) };
  };
  // static imports only ("import"./x.js" and from"./x.js"); import("…") is lazy and left out
  const seen = new Set<string>();
  const walk = (rel: string) => {
    if (seen.has(rel) || !existsSync(path.join(dist, rel))) return;
    seen.add(rel);
    const src = readFileSync(path.join(dist, rel), 'utf8');
    for (const spec of captures(src, /(?:\bimport|\bfrom)\s*["'](\.{1,2}\/[^"']+\.js)["']/g)) {
      walk(path.join(rel, '..', spec).replace(/^\.\//, ''));
    }
  };
  for (const ref of refs) walk(ref);
  const sum = (set: Set<string>) =>
    [...set].reduce(
      (a, r) => {
        const s = size(r);
        return { raw: a.raw + (s?.raw ?? 0), gzip: a.gzip + (s?.gzip ?? 0) };
      },
      { raw: 0, gzip: 0 },
    );
  const entry = sum(seen);
  const allJs = readdirSync(path.join(dist, 'assets')).filter((f) => f.endsWith('.js'));
  const result: Bundle = {
    dist,
    entryFiles: seen.size,
    entryRawKB: round(entry.raw / 1024),
    entryGzipKB: round(entry.gzip / 1024),
    totalJsFiles: allJs.length,
    routes: {},
  };
  // a route's first render: the entry's closure plus the lazy chunks the route actually fetched (from the fast 4G load)
  for (const [route, nets] of Object.entries(loadOut ?? {})) {
    const fetched = strings(nets.fast4g?.scripts)
      .map((p) => p.replace(/^\//, ''))
      .filter((p) => existsSync(path.join(dist, p)));
    const set = new Set([...seen, ...fetched]);
    const s = sum(set);
    result.routes[route] = {
      files: set.size,
      lazyFiles: [...set].filter((f) => !seen.has(f)).map((f) => path.basename(f)),
      rawKB: round(s.raw / 1024),
      gzipKB: round(s.gzip / 1024),
    };
  }
  return result;
}

// ---------- report ----------
function markdown(res: Result) {
  const L: string[] = [];
  const f = (x: unknown) => {
    if (x === null || x === undefined) return '–';
    if (typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean') return String(x);
    if (Array.isArray(x)) return x.join(',');
    return JSON.stringify(x);
  };
  L.push(
    `# Hub perf: ${res.config} (${res.base})`,
    '',
    `${res.date}. Phone 390x844 @3x, touch, iPhone UA. ${res.note}`,
    '',
  );
  for (const [engine, routesOut] of Object.entries(res.gestures ?? {})) {
    L.push(
      `## Gestures, ${engine}${engine === 'chromium' ? ' (CPU 4x throttled)' : ' (unthrottled: WebKit cannot throttle CPU)'}`,
      '',
    );
    L.push(
      `| route | gesture | frames | mean ms | p95 ms | max ms | % >16.7 | % >25 | ${engine === 'chromium' ? 'long tasks (ms)' : 'rAF gaps >50 ms'} | tap: effect frame ms | tap: swallowed | tap ms after start |`,
      '|---|---|---|---|---|---|---|---|---|---|---|---|',
    );
    for (const [path, r] of Object.entries(routesOut)) {
      for (const [name, g] of Object.entries(r.gestures)) {
        if (g.error) {
          L.push(`| ${path} | ${name} | error: ${f(g.error)} ||||||||||`);
          continue;
        }
        const lt = engine === 'chromium' ? `${f(g.longtasks)} (${f(g.longtaskMs)})` : f(g.gaps50);
        if (g.type === 'tap')
          L.push(
            `| ${path} | ${name} | | | | | | | ${engine === 'chromium' ? `event timing max ${f(g.eventTimingMaxDuration)} ms` : 'n/a'} | ${f(g.effectFrameMs)} | ${f(g.swallowed)} | ${f(g.tapAfterStartMs)} |`,
          );
        else
          L.push(
            `| ${path} | ${name} | ${f(g.frames)} | ${f(g.mean)} | ${f(g.p95)} | ${f(g.max)} | ${f(g.over16)} | ${f(g.over25)} | ${lt} | | | |`,
          );
      }
    }
    L.push(
      '',
      `### Glass on screen, ${engine}`,
      '',
      '| route | backdrop-filter (visible / mounted) | scroll-edge bands visible at top / scrolled (mounted) | Glisse WebGL canvases (visible / mounted) |',
      '|---|---|---|---|',
    );
    for (const [path, r] of Object.entries(routesOut)) {
      const g = r.glass;
      const s = r.glassScrolled;
      L.push(
        `| ${path} | ${g.backdrop} / ${g.backdropMounted} | ${g.edgeBands} / ${s ? s.edgeBands : '–'} (${g.edgeBandsMounted}) | ${g.webglCanvases} / ${g.webglCanvasesMounted} |`,
      );
      for (const [name, o] of Object.entries(r.glassSheetOpen ?? {}))
        if (!('error' in o))
          L.push(
            `| ${path}, ${name} (open) | ${o.backdrop} / ${o.backdropMounted} | ${o.edgeBands} (${o.edgeBandsMounted}) | ${o.webglCanvases} / ${o.webglCanvasesMounted} |`,
          );
    }
    L.push('');
  }
  if (res.loads) {
    L.push(
      '## Cold loads, Chromium CPU 4x (median of runs)',
      '',
      '| route | LCP slow 4G | FCP slow 4G | LCP fast 4G | FCP fast 4G | JS files | JS transferred KB | JS gzip-9 KB | static first-render JS gzip KB |',
      '|---|---|---|---|---|---|---|---|---|',
    );
    for (const [path, n] of Object.entries(res.loads)) {
      const s = n.slow4g ?? {};
      const q = n.fast4g ?? {};
      L.push(
        `| ${path} | ${f(round(num(s.lcp), 0))} | ${f(round(num(s.fcp), 0))} | ${f(round(num(q.lcp), 0))} | ${f(round(num(q.fcp), 0))} | ${f(q.jsFiles)} | ${f(q.jsEncodedKB)} | ${f(q.jsGzipKB)} | ${f(res.bundle?.routes[path]?.gzipKB)} |`,
      );
    }
    L.push('');
  }
  if (res.bundle)
    L.push(
      `Static entry closure (index.html script + modulepreloads + static imports): ${res.bundle.entryFiles} files, ${String(res.bundle.entryGzipKB)} KB gzip, ${String(res.bundle.entryRawKB)} KB raw.`,
      '',
    );
  return L.join('\n');
}

// ---------- main ----------
const res: Result = {
  config: configFile,
  base,
  date: new Date().toISOString(),
  runs,
  note: 'Medians of runs. Chromium: full Chromium in new headless mode, software rendering (no GPU in WSL). WebKit: Playwright WPE build, no CPU throttling, no Event Timing or Long Tasks API (rAF gaps > 50 ms stand in). Networks: slow 4G 150 ms RTT 1.6/0.75 Mbps, fast 4G 40 ms RTT 9/1.5 Mbps (CDP emulation).',
};
const t0 = Date.now();
if (parts.includes('gestures')) {
  const byEngine: Record<string, Record<string, RouteGestures>> = {};
  res.gestures = byEngine;
  for (const engine of browsers) byEngine[engine] = await gestures(engine); // one browser at a time
}
if (parts.includes('load')) res.loads = await loads();
if (args.dist) res.bundle = bundle(String(args.dist), res.loads);
res.seconds = Math.round((Date.now() - t0) / 1000);
writeFileSync(`${out}.json`, JSON.stringify(res, null, 2));
writeFileSync(`${out}.md`, markdown(res));
log(`done in ${res.seconds}s: ${out}.json, ${out}.md`);
