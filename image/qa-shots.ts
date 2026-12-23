// `qa-browser shots <plan.json>`: opens every page of a plan once per app copy and variant (language, theme, user), goes
// through the widths by resizing it, and leaves one picture sheet per page plus a list of what looks wrong. A page load
// takes seconds and a resize a fraction of one, so a whole matrix is done in about the time of a few loads.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, homedir, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import {
  blocked,
  HELP,
  settle,
  SHEET_WIDTH,
  sheets,
  type PagePlan,
  type Plan,
  type Shot,
  type Variant,
} from './qa-plan.ts';
import type { BrowserContext, Page, chromium } from 'playwright';

async function main(file: string): Promise<void> {
  const plan = JSON.parse(readFileSync(file, 'utf8')) as Plan;
  const { apps, pages, variants, widths } = settle(plan);
  const out = resolve(plan.out ?? 'shots');
  const height = plan.height ?? 900;
  mkdirSync(out, { recursive: true });
  const require = createRequire(join(homedir(), '.bun/install/global/node_modules/'));
  const playwright = require('playwright') as { chromium: typeof chromium };
  const browser = await playwright.chromium.connectOverCDP(process.env['QA_BROWSER'] ?? '');
  const since = Date.now();
  const shots: Shot[] = [];
  const contexts: BrowserContext[] = [];

  // one context per app copy and variant: its pages share the sign-in and the files already loaded
  const open = async (url: string, variant: Variant) => {
    const context = await browser.newContext({
      viewport: { width: widths[0] ?? 1440, height },
      reducedMotion: 'reduce',
    });
    contexts.push(context);
    const login = variant.login ?? plan.login;
    if (login) {
      const headers = { Origin: url, ...login.headers };
      const answer = await context.request.post(login.url, { data: login.data, headers });
      if (!answer.ok()) throw new Error(`sign in at ${login.url}: ${answer.status()}`);
    }
    await context.addInitScript((kept: Record<string, string>) => {
      for (const [k, v] of Object.entries(kept)) localStorage.setItem(k, v);
    }, variant.storage ?? {});
    return context;
  };

  // fonts and pictures in, no transition running, and everything in the same place three looks in a row;
  // at most a second and a half, since a live map or a clock never holds still
  const still = async (page: Page): Promise<void> => {
    await page.evaluate(async () => {
      await document.fonts.ready;
      const where = (): string => {
        let sum = document.body.textContent.length;
        for (const e of document.body.querySelectorAll('*')) {
          const r = e.getBoundingClientRect();
          sum += r.left * 3 + r.top * 5 + r.width * 7 + r.height * 11;
        }
        const loading = [...document.images].some((x) => !x.complete && x.loading !== 'lazy');
        const moving = document.getAnimations().some((x) => x instanceof CSSTransition && x.playState === 'running');
        return loading || moving ? `busy ${Math.random()}` : sum.toFixed(1);
      };
      let last = '';
      const end = performance.now() + 1500;
      for (let same = 0; same < 2 && performance.now() < end;) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        const now = where();
        same = now === last ? same + 1 : 0;
        last = now;
      }
    });
  };

  const visit = async (
    context: BrowserContext,
    app: string,
    url: string,
    variant: string,
    name: string,
    p: PagePlan,
  ) => {
    const page = await context.newPage();
    const from = Date.now();
    const problems = new Set<string>();
    const outside = (address: string): boolean =>
      (plan.block ?? []).some((h) => `.${new URL(address).hostname}`.endsWith(`.${h}`));
    page.on('pageerror', (e) => problems.add(`uncaught ${e.message.slice(0, 200)}`));
    page.on('console', (m) => {
      const from = m.location().url;
      if (m.type() !== 'error' || (URL.canParse(from) && outside(from))) return;
      if (!(plan.ignore ?? []).some((x) => m.text().includes(x))) problems.add(`console ${m.text().slice(0, 200)}`);
    });
    page.on('response', (r) => {
      if (r.status() >= 400) problems.add(`${r.status()} ${r.request().method()} ${r.url().slice(0, 160)}`);
    });
    page.on('requestfailed', (r) => {
      const why = r.failure()?.errorText ?? '';
      if (why !== 'net::ERR_ABORTED' && !outside(r.url())) problems.add(`failed ${r.url().slice(0, 160)} ${why}`);
    });
    const shoot = async (width: number): Promise<void> => {
      const path = join(out, [name, app, variant, width].join('_') + '.jpg');
      const target = p.focus ? page.locator(p.focus).first() : page;
      await target.screenshot({
        path,
        type: 'jpeg',
        quality: 80,
        timeout: 15_000,
        ...(p.focus ? {} : { fullPage: true }),
      });
      const beside = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      const check = p.check ?? plan.check;
      const found = check ? await page.evaluate(check) : undefined;
      const mine = [...problems, ...(beside > 1 ? [`scrolls sideways by ${beside}px`] : [])];
      if (found) mine.push(`check: ${JSON.stringify(found).slice(0, 400)}`);
      shots.push({ page: name, app, variant, width, file: path, problems: mine, ...(check ? { check: found } : {}) });
      problems.clear();
    };
    try {
      // blocked in the browser itself: Playwright's own routing would turn its cache off, and each load start over
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.setBlockedURLs', { urls: blocked(plan.block ?? []) });
      for (const selector of plan.dismiss ?? [])
        await page.addLocatorHandler(page.locator(selector).first(), (l) =>
          l.click({ timeout: 5_000 }).catch(() => {}),
        );
      await page.goto(url + p.path, { timeout: 30_000 });
      if (p.ready) await page.locator(p.ready).first().waitFor({ timeout: 15_000 });
      else await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
      for (const [action, target, value = ''] of p.steps ?? []) {
        const on = page.locator(target).first();
        if (action === 'goto') await page.goto(url + target, { timeout: 30_000 });
        else if (action === 'wait') await on.waitFor({ timeout: 15_000 });
        else if (action === 'click') await on.click({ timeout: 15_000 });
        else if (action === 'fill') await on.fill(value, { timeout: 15_000 });
        else await on.press(value, { timeout: 15_000 });
      }
      for (const width of widths) {
        await page.setViewportSize({ width, height });
        await still(page);
        await shoot(width);
      }
    } catch (e) {
      const path = join(out, [name, app, variant, 'FAILED'].join('_') + '.jpg');
      await page.screenshot({ path, type: 'jpeg', quality: 80, timeout: 8_000 }).catch(() => {
        writeFileSync(path, '');
      });
      const said = String(e instanceof Error ? e.message : e).split('\n')[0];
      const width = page.viewportSize()?.width ?? 0;
      shots.push({ page: name, app, variant, width, file: path, problems: [`FAILED ${said}`, ...problems] });
    } finally {
      if (process.env['QA_SHOTS_TIMES']) console.log(`${name} ${app} ${variant} ${Date.now() - from} ms`);
      await page.close();
    }
  };

  const draw = async (name: string): Promise<string[]> => {
    const files: string[] = [];
    const context = await browser.newContext({ viewport: { width: SHEET_WIDTH, height: 400 } });
    contexts.push(context);
    const picture = (path: string): string => `data:image/jpeg;base64,${readFileSync(path, 'base64')}`;
    for (const [i, html] of sheets(
      shots.filter((s) => s.page === name),
      picture,
    ).entries()) {
      const page = await context.newPage();
      await page.setContent(html, { waitUntil: 'load' });
      const path = join(out, `sheet_${name}_${i + 1}.jpg`);
      files.push(path);
      await page.screenshot({ path, type: 'jpeg', quality: 85, fullPage: true });
      await page.close();
    }
    return files;
  };

  try {
    const jobs: (() => Promise<void>)[] = [];
    for (const [app, url] of apps)
      for (const [variant, v] of variants) {
        const context = await open(url, v);
        for (const [name, p] of pages) jobs.push(() => visit(context, app, url, variant, name, p));
      }
    const atOnce = (loadavg()[0] ?? 0) > availableParallelism() * 3 ? 2 : 4;
    await Promise.all(
      Array.from({ length: atOnce }, async () => {
        for (let job = jobs.shift(); job; job = jobs.shift()) await job();
      }),
    );
    const drawn = (await Promise.all(pages.map(([name]) => draw(name)))).flat();
    writeFileSync(join(out, 'results.json'), JSON.stringify(shots, null, 1));
    const wrong = shots.filter((s) => s.problems.length);
    console.log(
      `${shots.length} shots in ${((Date.now() - since) / 1000).toFixed(0)} s, ${wrong.length} with problems`,
    );
    for (const s of wrong) {
      const said = s.problems.slice(0, 4).join(' | ').replace(/\s+/g, ' ');
      console.log(`${s.page} ${s.app} ${s.variant} ${s.width}: ${said}`);
    }
    console.log(
      `look at each sheet (each shot is a file beside it, all results in results.json):\n${drawn.join('\n')}`,
    );
  } finally {
    await Promise.all(contexts.map((c) => c.close().catch(() => {})));
  }
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) {
    console.log(HELP);
    process.exit(2);
  }
  main(file).then(
    () => process.exit(0),
    (e: unknown) => {
      console.error(`qa-shots: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    },
  );
}
