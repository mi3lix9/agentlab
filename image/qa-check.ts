// `qa-browser check <file>`: runs all the checks of a file at once and prints a line for each, then picture sheets. Trying claims
// one step at a time spends its minutes between the steps; here the browser goes through dozens of them in one go.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import type { pace as setPace } from './qa-clock.ts';
import { grids, SHEET_WIDTH, type Picture } from './qa-plan.ts';

const AT = 3; // checks at once: more pages than that in one Chrome only wait for each other
const KEPT = 6; // open pages, the ones kept for the next run included
const LIMIT_MS = 30_000; // for one check
const WAIT_MS = 10_000; // what a check waits for something on its page
const FEW = 3; // failures that are always run again: more than that and than half of all is a mistake in the file
const REST_MS = 3000; // the longest wait for a page to come to rest
const OFFERS = 700; // characters of what a page has to click, beside a check that did not find its own

export const CHECK_HELP = `usage: qa-browser check <file.mjs> [part of a name ...]    (a part: only the checks whose name has it)
The file has every check of your claims; they run ${AT} at a time, a line for each and a picture at its end:
  export const apps = { head: 'http://localhost:5173', base: 'http://localhost:5273' };      // base only when compared
  export async function open(browser, url, as) {                     // a page signed in and ready, for the checks to share
    const page = await (await browser.newContext({ locale: as === 'arabic' ? 'ar' : 'en' })).newPage();
    await page.goto(url); await page.getByText('Trees').waitFor(); return page;
  }
  export const reset = async (page, { go }) => { ... };              // optional: back to the start without a load
  export default (check) => {
    check('1 a tap opens the sheet', async (page, { same }) => {
      await page.getByText('Tree 7').click();
      same(await page.getByRole('dialog').count(), 1);               // or return a value: it is in the table
    });
    for (const width of [390, 1440]) check('2 fits at ' + width, async (page) => { ... }, { apps: ['head'], as: 'arabic' });
  };
A check starts on the page as \`open\` left it, stands alone, and fails when it throws. Its second argument has: app, url, as,
go(page, address, locator), shot(label) for a picture on the way, same(actual, wanted), assert, pace(page, 1).
Options: { apps: [...], as: 'anything open() knows', fresh: true (a newly opened page), slow: true (the real clock, for
what measures time or drags) }. Each line comes as its check ends, so put no \`timeout\` around it: that is refused. A check that did
not find something prints what the page had instead: take the names from there, for all of them at once. What fails is run
again at the end, on a new page at the real clock, and only then called FAILED; when most fail, the file is wrong: fix it and run them again by name.`;

interface Tools {
  app: string;
  url: string;
  as: string;
  go: Go;
  pace: typeof setPace;
  assert: typeof assert;
  same: (actual: unknown, wanted: unknown) => void;
  shot: (label: string) => Promise<void>;
}
type Go = (page: Page, to: string, seen: Locator) => Promise<unknown>;
type Run = (page: Page, tools: Tools) => unknown;
interface Options {
  apps?: string[];
  as?: string;
  fresh?: boolean;
  slow?: boolean;
}
interface CheckFile {
  apps: Record<string, string>;
  open: (browser: Browser, url: string, as: string) => Promise<Page | { page: Page }>; // a kit's helper gives the second
  reset?: (page: Page, tools: Tools) => Promise<unknown>;
  default: (check: (name: string, run: Run, options?: Options) => void) => unknown;
}
interface Case extends Options {
  n: number;
  name: string;
  run: Run;
  app: string;
  key: string; // cases with the same one can share a page
}
interface Tab {
  page: Page;
  key: string;
  home: string;
  used: boolean;
  problems: string[];
}
interface Outcome {
  ok: boolean;
  said: string;
  ms: number;
  problems: string[];
  pictures: Picture[];
  offers?: string;
}
/** The pages a session keeps between runs, and the text of the `open` that made them. */
export interface Pool {
  tabs: Tab[];
  open: string;
}

const text = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).split('\n').slice(0, 6).join(' ').slice(0, 500);
const show = (v: unknown) =>
  (typeof v === 'string' ? v : inspect(v, { depth: 5, breakLength: Infinity })).slice(0, 600);

function same(actual: unknown, wanted: unknown): void {
  if (inspect(actual, { depth: 9, sorted: true }) !== inspect(wanted, { depth: 9, sorted: true }))
    throw new Error(`${show(actual)}, not ${show(wanted)}`);
}

// Runs in the page, as text: what tests this file has no browser types.
const OFFERED = `(() => {
  const seen = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const layers = [...document.querySelectorAll('[role=dialog],[role=alertdialog],[role=menu],[role=listbox]')];
  const layer = layers.findLast(seen);
  const kinds = 'button,a[href],input,select,textarea,[role=button],[role=menuitem],[role=tab],[role=option],[role=switch]';
  const all = [...(layer ?? document.body).querySelectorAll(kinds)].filter(seen);
  // the page's own content ahead of the menus every page has
  const own = all.filter((e) => e.closest('main') && !e.closest('nav'));
  const found = [...own, ...all].map((e) => {
    const name = e.getAttribute('aria-label') || e.textContent || e.getAttribute('placeholder') || e.title || '';
    return (e.getAttribute('role') ?? e.tagName.toLowerCase()) + ' "' + name.replace(/\\s+/g, ' ').trim().slice(0, 40) + '"';
  });
  const where = location.pathname + (layer ? ', in the open ' + layer.getAttribute('role') : '');
  return where + ': ' + [...new Set(found)].join(', ');
})()`;

// What can be used on the page by its names, in the open dialog or menu if there is one: the right name for a wrong selector.
async function offered(page: Page): Promise<string> {
  const names = await within(page.evaluate<string>(OFFERED), 2000).catch(() => '');
  return names.length > OFFERS ? `${names.slice(0, OFFERS)}...` : names;
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`not done after ${ms / 1000} s`));
    }, ms);
  });
  return Promise.race([work, late]).finally(() => {
    clearTimeout(timer);
  });
}

async function cases(file: CheckFile, only: string[]): Promise<Case[]> {
  const all: Case[] = [];
  let n = 0;
  await file.default((name, run, options = {}) => {
    n++;
    if (only.length && !only.some((part) => name.includes(part))) return;
    for (const app of options.apps ?? Object.keys(file.apps)) {
      if (!file.apps[app]) throw new Error(`${name}: there is no app "${app}" in apps`);
      all.push({ ...options, n, name, run, app, key: `${app} ${options.as ?? ''}` });
    }
  });
  if (!all.length)
    throw new Error(only.length ? `no check has ${only.join(' or ')} in its name` : 'the file has no checks');
  return all;
}

/** Runs the checks of `path` and prints their table; `pool` holds the pages from run to run. */
export async function runChecks(
  browser: Browser,
  pool: Pool,
  {
    path,
    only,
    out,
    go,
    pace,
    log,
  }: Pick<Tools, 'go' | 'pace'> & { path: string; only: string[]; out: string; log: (line: string) => void },
): Promise<void> {
  const file = (await import(`${pathToFileURL(path).href}?at=${Date.now()}`)) as CheckFile;
  if (typeof file.apps !== 'object' || typeof file.open !== 'function' || typeof file.default !== 'function')
    throw new Error(CHECK_HELP);
  const all = await cases(file, only);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const since = Date.now();

  const close = async (tab: Tab) => {
    pool.tabs = pool.tabs.filter((t) => t !== tab);
    await tab.page
      .context()
      .close()
      .catch(() => {});
  };
  // pages opened another way are of no use
  const opened = `${file.open.toString()} ${JSON.stringify(file.apps)}`;
  if (pool.open !== opened) await Promise.all(pool.tabs.map(close));
  pool.open = opened;

  const openTab = async (c: Case): Promise<Tab> => {
    const got = await file.open(browser, file.apps[c.app] ?? '', c.as ?? '');
    const page = 'page' in got ? got.page : got;
    page.context().setDefaultTimeout(WAIT_MS);
    const tab: Tab = { page, key: c.key, home: page.url(), used: false, problems: [] };
    page.on('pageerror', (e) => tab.problems.push(`uncaught ${text(e)}`));
    page.on('console', (m) => {
      // what the check itself blocks is no problem of the app
      if (m.type() === 'error' && !m.text().includes('ERR_BLOCKED_BY_CLIENT'))
        tab.problems.push(`console ${m.text().split('\n')[0]?.slice(0, 200)}`);
    });
    page.on('response', (r) => {
      if (r.status() >= 500) tab.problems.push(`${r.status()} ${r.request().method()} ${r.url().slice(0, 160)}`);
    });
    return tab;
  };
  const tools = (c: Case, page: Page, pictures: Picture[]): Tools => ({
    app: c.app,
    url: file.apps[c.app] ?? '',
    as: c.as ?? '',
    go,
    pace,
    assert,
    same,
    shot: async (label) => {
      const picture = join(out, `${c.n}-${c.app}-${pictures.length + 1}.jpg`);
      await page.screenshot({ path: picture, type: 'jpeg', quality: 70, timeout: 8000 });
      pictures.push({ file: picture, title: `${c.name}${label ? ` · ${label}` : ''} · ${c.app}`, bad: false });
    },
  });
  // The page as `open` left it: a new one when it was never used or cannot be brought back.
  const ready = async (c: Case, tab: Tab | undefined): Promise<Tab> => {
    if (tab && !c.fresh) {
      try {
        if (tab.used && file.reset) await within(file.reset(tab.page, tools(c, tab.page, [])), LIMIT_MS);
        else if (tab.used) {
          await tab.page.goto(tab.home, { waitUntil: 'load' });
          await tab.page.waitForTimeout(REST_MS);
        }
        return tab;
      } catch {
        // opened again below
      }
    }
    if (tab) await close(tab);
    return within(openTab(c), LIMIT_MS * 2);
  };
  const attempt = async (c: Case, before: Tab | undefined, slow: boolean): Promise<[Outcome, Tab | undefined]> => {
    const pictures: Picture[] = [];
    let tab: Tab | undefined;
    let start = Date.now();
    let ok = true;
    let said = '';
    let offers: string | undefined;
    try {
      tab = await ready(c, before);
      tab.used = true;
      tab.problems.length = 0;
      if (slow) await pace(tab.page, 1);
      start = Date.now();
      const answer = await within(Promise.resolve(c.run(tab.page, tools(c, tab.page, pictures))), LIMIT_MS);
      if (answer !== undefined) said = show(answer);
    } catch (e) {
      ok = false;
      said = tab ? text(e) : `the page did not open: ${text(e)}`;
      if (tab && /waiting for|strict mode/.test(said)) offers = await offered(tab.page);
    }
    const ms = Date.now() - start;
    if (tab) {
      await tools(c, tab.page, pictures)
        .shot('')
        .catch(() => {});
      const last = pictures.at(-1);
      if (last) last.bad = !ok;
    }
    const problems = [...new Set(tab?.problems)];
    // what a failed check or the real clock leaves behind is nothing for the next one
    if (tab && (!ok || slow)) {
      await close(tab);
      tab = undefined;
    }
    return [{ ok, said, ms, problems, pictures, ...(offers ? { offers } : {}) }, tab];
  };

  type Final = Outcome & { again?: string };
  const done = new Map<Case, Final>();
  const groups = Map.groupBy(all, (c) => c.n);
  const report = (n: number) => {
    const group = groups.get(n) ?? [];
    const said = group.flatMap((c) => {
      const o = done.get(c);
      return o ? [{ c, o }] : [];
    });
    if (said.length < group.length) return;
    const words = said.map(({ c, o }) => ({
      app: c.app,
      text: [o.ok ? '' : 'FAILED', o.said, o.again, ...o.problems.slice(0, 3)].filter(Boolean).join(' | '),
    }));
    const title = `${said.every(({ o }) => o.ok) ? 'ok    ' : 'FAILED'} ${group[0]?.name}`;
    if (new Set(words.map((w) => w.text)).size === 1) {
      log(
        `${title}${words[0]?.text ? `: ${words[0].text}` : ''}${words.length > 1 ? `  (${words.map((w) => w.app).join(' = ')})` : ''}`,
      );
      return;
    }
    log(`${title}  (${words.map((w) => w.app).join(' and ')} differ)`);
    for (const w of words) log(`         ${w.app}: ${w.text || 'ok'}`);
  };
  const finish = (c: Case, outcome: Final) => {
    done.set(c, outcome);
    report(c.n);
  };
  const failures: [Case, Outcome][] = [];
  const waiting = [...all];
  const working = new Map<string, number>();
  const told = new Set<string>();
  const work = async () => {
    let tab: Tab | undefined;
    while (waiting.length) {
      // the same page as long as it has checks; then the kind of page with the most left for each worker on it
      const share = (key: string) => waiting.filter((c) => c.key === key).length / (1 + (working.get(key) ?? 0));
      const next =
        waiting.find((c) => c.key === tab?.key) ??
        waiting.reduce((best, c) => (share(c.key) > share(best.key) ? c : best));
      waiting.splice(waiting.indexOf(next), 1);
      if (tab?.key !== next.key) {
        const kept = pool.tabs.findIndex((t) => t.key === next.key);
        const [found] = kept === -1 ? [] : pool.tabs.splice(kept, 1);
        if (tab) pool.tabs.push(tab);
        tab = found;
        // one that no check waits for makes room, and a kit's helper can open the next page in it
        const over = pool.tabs.length > KEPT - AT && pool.tabs.find((t) => !waiting.some((c) => c.key === t.key));
        if (over) await close(over);
      }
      working.set(next.key, (working.get(next.key) ?? 0) + 1);
      const [first, left] = await attempt(next, tab, next.slow ?? false);
      tab = left;
      working.set(next.key, (working.get(next.key) ?? 1) - 1);
      if (first.ok) finish(next, first);
      else {
        failures.push([next, first]);
        log(`       ${next.name} (${next.app}) failed once: ${first.said}`);
        if (first.offers && !told.has(first.offers)) log(`         the page had ${first.offers}`);
        told.add(first.offers ?? '');
      }
    }
    if (tab) pool.tabs.push(tab);
  };
  await Promise.all(Array.from({ length: Math.min(AT, all.length) }, work));
  const mistaken = failures.length > Math.max(FEW, all.length / 2);
  const again = async ([c, first]: [Case, Outcome]): Promise<Outcome> => {
    const [second, rest] = await attempt({ ...c, fresh: true }, undefined, true);
    if (rest) await close(rest);
    const before = second.ok ? `passed on a new page at the real clock; before: ${first.said}` : 'failed twice';
    finish(c, { ...second, again: before });
    return second;
  };
  // Many that fail with the same words have one cause: the first one speaks for them, unless it passes now.
  const alike = [...Map.groupBy(failures, ([, first]) => first.said).values()];
  const queue = alike.flatMap((group) => (group.length > FEW ? [group] : group.map((one) => [one])));
  const retry = async () => {
    for (let group = queue.shift(); group; group = queue.shift()) {
      const [one, ...others] = group;
      if (!one) continue;
      if (mistaken) {
        for (const [c, first] of group) finish(c, { ...first, again: 'not run again' });
        continue;
      }
      if ((await again(one)).ok) queue.push(...others.map((other) => [other]));
      else
        for (const [c, first] of others)
          finish(c, {
            ...first,
            again: `not run again: "${one[0].name}" failed twice, the first time with the same words`,
          });
    }
  };
  await Promise.all(Array.from({ length: AT }, retry));
  await Promise.all(pool.tabs.slice(0, Math.max(0, pool.tabs.length - KEPT)).map(close));

  const failed: string[] = [];
  const pictures: Picture[] = [];
  for (const group of groups.values()) {
    const bad = group.filter((c) => !done.get(c)?.ok);
    if (bad.length) failed.push(`${group[0]?.name} (${bad.map((c) => c.app).join(', ')})`);
    pictures.push(...group.flatMap((c) => done.get(c)?.pictures ?? []));
  }
  if (mistaken)
    log(
      'Most checks failed, which is likely a mistake in the file (a selector, a login, an address): fix it and run them again.',
    );
  const made = await draw(browser, pictures, out);
  log(
    `${all.length - [...done.values()].filter((o) => !o.ok).length} of ${all.length} runs ok in ${((Date.now() - since) / 1000).toFixed(0)} s.${failed.length ? ` Failed: ${failed.join('; ')}` : ''}`,
  );
  log(`Look at every sheet, a failed check has a red title (single pictures in ${out}):\n${made.join('\n')}`);
}

async function draw(browser: Browser, pictures: Picture[], out: string): Promise<string[]> {
  const context: BrowserContext = await browser.newContext({ viewport: { width: SHEET_WIDTH, height: 400 } });
  try {
    const page = await context.newPage();
    const made: string[] = [];
    const html = grids(pictures, (f) => `data:image/jpeg;base64,${readFileSync(f, 'base64')}`);
    for (const [i, sheet] of html.entries()) {
      await page.setContent(sheet, { waitUntil: 'load' });
      const path = join(out, `sheet_${i + 1}.jpg`);
      await page.screenshot({ path, type: 'jpeg', quality: 80, fullPage: true });
      made.push(path);
    }
    return made;
  } finally {
    await context.close();
  }
}
