// `qa-browser page <name>`: runs the step on its standard input against a page that stays open between steps. A script
// opens, signs in and loads again for every try; here a step that fails costs only itself, and the page is still there
// to look at. Each name has a process of its own (`serve`) that holds a Chrome, and ends after some idle minutes.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as listen, type AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import type { Browser, BrowserContextOptions, chromium, Locator, Page } from 'playwright';
import { CHECK_HELP, runChecks, type Pool } from './qa-check.ts';
import { clock, pace, RATE } from './qa-clock.ts';

const DIR = process.env['QA_PAGE_DIR'] ?? '/tmp/qa-page';
const IDLE_MS = Number(process.env['QA_PAGE_IDLE'] ?? 6 * 60) * 1000; // its memory is for others then
const MOST = 16; // pages kept open at once: each holds a Chrome of a few hundred MB
const WAIT_MS = 10_000; // what a step waits for something on an open page
const MOVE_MS = 3000; // an app that has not shown the address by then does not follow it without a load
const STEPS = Number(process.env['QA_PAGE_MOST'] ?? 15); // steps one page takes: what is left then belongs in a file of checks
const HELP = `usage: qa-browser page <name> <<'EOF' ... EOF    (or: page <name> <file>, page <name> end)
To find out how something works or why it failed. Checking claims: \`qa-browser check\`, all of them in one go; a page takes
${STEPS} steps and no more.
Runs a step of Playwright code against a page that stays open between steps. The first step opens it:
  state.page = await (await browser.newContext()).newPage(); await state.page.goto('http://localhost:5173')
What a step puts on \`state\` is a variable of the next ones (here: page). console.log prints, and so does what it returns.
The clock of its pages runs ${RATE} times as fast, and waitForTimeout ends once the page has nothing left to do. Clicks, taps, keys
and looking end up the same. Only for a claim that measures time or is about a drag, a fling or the wheel, and to confirm a
failure: \`await pace(page, 1)\`, and \`pace(page, ${RATE})\` after it.
Another address of the same app: \`await go(page, '/?id=7', page.getByText('Tree 7'))\` moves there without loading, 4 times
as fast, and waits for what only that address shows; it loads the address when that does not come up.
The same check over many cases that each need a load: \`return sweep(page, cases, async (tab, item) => { ... })\` hands them out to 3 tabs side by
side, signed in like page but with a storage of their own, and gives the answers in order; a case that fails says so in
its place. fn loads the tab. Options: { at: tabs, ready: async (tab) => { mocks }, locale, colorScheme, ... }. Cases that
differ only in width are one case: load once, then tab.setViewportSize for each.
Import with \`await import('/path/lib.mjs')\`. A step that fails leaves the page as it is: look, then send the next one.`;

interface Session {
  pid: number;
  port: number;
}
type State = Record<string, unknown> & { browser: Browser };

interface SweepOptions extends BrowserContextOptions {
  at?: number;
  ready?: (tab: Page) => Promise<unknown>;
}

const file = (name: string, end: string) => join(DIR, `${name}.${end}`);
const said = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n').slice(0, 14).join('\n');
const pause = (ms: number) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sessions(): (Session & { name: string })[] {
  return readdirSync(DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ name: f.slice(0, -5), ...(JSON.parse(readFileSync(join(DIR, f), 'utf8')) as Session) }));
}

async function connect(port: number): Promise<Browser> {
  const require = createRequire(join(homedir(), '.bun/install/global/node_modules/'));
  const playwright = require('playwright') as { chromium: typeof chromium };
  return playwright.chromium.connectOverCDP(`http://127.0.0.1:${port}`);
}

// Moves the app to another address the way its own links do, and loads it when `seen` does not show up.
async function go(page: Page, to: string, seen: Locator): Promise<'moved' | 'loaded'> {
  const url = new URL(to, page.url());
  const here = url.origin === new URL(page.url()).origin;
  if (here && !(await seen.first().isVisible())) {
    await page.evaluate((href) => {
      history.pushState(null, '', href);
      dispatchEvent(new PopStateEvent('popstate', { state: null }));
    }, url.href);
    const moved = await seen
      .first()
      .waitFor({ timeout: MOVE_MS })
      .then(
        () => true,
        () => false,
      );
    if (moved) return 'moved';
  }
  // what is there already says nothing about the new address
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await seen.first().waitFor({ timeout: WAIT_MS });
  return 'loaded';
}

// Runs `fn` over the items in several tabs at once. Each tab has a context of its own, since cases often set localStorage.
async function sweep<T, R>(
  page: Page,
  items: readonly T[],
  fn: (tab: Page, item: T) => Promise<R>,
  { at = 3, ready, ...options }: SweepOptions = {},
): Promise<(R | string)[]> {
  const browser = page.context().browser();
  if (!browser) throw new Error('the page has no browser');
  const storageState = await page.context().storageState({ indexedDB: true });
  const answers: (R | string)[] = [];
  let next = 0;
  const work = async () => {
    const context = await browser.newContext({ viewport: page.viewportSize(), storageState, ...options });
    try {
      context.setDefaultTimeout(WAIT_MS);
      const tab = await context.newPage();
      await ready?.(tab);
      while (next < items.length) {
        const n = next++;
        try {
          answers[n] = await fn(tab, items[n] as T);
        } catch (e) {
          answers[n] = `FAILED: ${said(e)}`;
        }
      }
    } finally {
      await context.close();
    }
  };
  const ended = await Promise.allSettled(Array.from({ length: Math.min(at, items.length) }, work));
  for (const end of ended) if (end.status === 'rejected') throw end.reason;
  return answers;
}

// Ends a session's Chrome and what it left on disk.
async function closeChrome({ name, port }: { name: string; port: number }, browser?: Browser): Promise<void> {
  // first of all, so the next call opens a page of its own instead of finding this one on its way out
  for (const f of ['json', 'sock', 'png', 'shots']) rmSync(file(name, f), { recursive: true, force: true });
  try {
    const cdp = await (browser ?? (await connect(port))).newBrowserCDPSession();
    await cdp.send('Browser.close');
  } catch {
    // gone already
  }
  await pause(500); // Chrome writes its folder until it is gone
  rmSync(`/tmp/qa-browser-${port}.lock`, { force: true });
  rmSync(join(homedir(), `logs/qa-browser-${port}.log`), { force: true });
  rmSync(`/tmp/qa-browser-${port}`, { recursive: true, force: true, maxRetries: 5 });
}

async function freePort(): Promise<number> {
  const server = listen();
  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done);
  });
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => {
    server.close(done);
  });
  return port;
}

// The process that holds the page: takes one step at a time on its socket and answers with what it printed.
async function serve(name: string, port: number): Promise<void> {
  const browser = await connect(port);
  const pool: Pool = { tabs: [], open: '' };
  let steps = 0;
  process.env['QA_BROWSER'] = `http://127.0.0.1:${port}`; // a kit's own helper connects to the same Chrome
  const state: State = { browser };
  const open = browser.newContext.bind(browser);
  browser.newContext = async (options) => clock(await open(options));
  let ending = false;
  const end = async () => {
    if (ending) return;
    ending = true;
    await closeChrome({ name, port }, browser);
    process.exit(0);
  };
  let idle = setTimeout(() => void end(), IDLE_MS);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => void end());
  browser.on('disconnected', () => void end());
  // an event handler a step left behind may fail later: that is the step's, not the end of the page
  process.on('unhandledRejection', (e) => {
    console.error(said(e));
  });

  const step = async (code: string, print: (line: string) => void): Promise<boolean> => {
    const log = (...parts: unknown[]) => {
      print(parts.map((p) => (typeof p === 'string' ? p : inspect(p, { depth: 6, breakLength: 160 }))).join(' '));
    };
    const names = Object.keys(state).filter(
      (k) => /^[A-Za-z_$][\w$]*$/.test(k) && !['state', 'console', 'sweep', 'go', 'pace'].includes(k),
    );
    try {
      // oxlint-disable-next-line typescript/no-implied-eval, eslint/no-new-func -- running the step it is given is what this is for
      const make = new Function(
        'state',
        'console',
        'sweep',
        'go',
        'pace',
        ...names,
        `return (async () => {\n${code}\n})()`,
      ) as (...values: unknown[]) => Promise<unknown>;
      const answer = await make(
        state,
        { log, error: log, warn: log, info: log },
        sweep,
        go,
        pace,
        ...names.map((k) => state[k]),
      );
      if (answer !== undefined) log(answer);
      return true;
    } catch (e) {
      print(said(e));
      if (e instanceof SyntaxError && e.message.includes('import')) print("Import with: await import('/path/lib.mjs')");
      const page = browser.contexts().at(-1)?.pages().at(-1);
      if (page) {
        const picture = file(name, 'png');
        const took = await page.screenshot({ path: picture, timeout: 5000 }).then(
          () => true,
          () => false,
        );
        print(`The page is still open at ${page.url()}${took ? `, as in ${picture}` : ''}`);
      }
      return false;
    } finally {
      // opening may take long on a busy machine; on an open page a long wait is a wrong selector
      for (const context of browser.contexts()) context.setDefaultTimeout(WAIT_MS);
    }
  };

  const check = async (what: { path: string; only: string[] }, print: (line: string) => void): Promise<boolean> => {
    try {
      await runChecks(browser, pool, { ...what, out: file(name, 'shots'), go, pace, log: print });
      return true;
    } catch (e) {
      print(e instanceof Error ? e.message : String(e));
      return false;
    }
  };

  let last: Promise<unknown> = Promise.resolve();
  const server = createServer((req, res) => {
    let code = '';
    req.setEncoding('utf8');
    req.on('data', (part: string) => (code += part));
    req.on('end', () => {
      if (req.method === 'DELETE') {
        ending = true; // answered once it is all gone
        void closeChrome({ name, port }, browser).then(() => {
          res.end(() => process.exit(0));
        });
        return;
      }
      const checks = req.headers['x-checks'] ? (JSON.parse(code) as { path: string; only: string[] }) : null;
      clearTimeout(idle);
      // the caller was stopped in the middle of its step: the step cannot be, so the page goes
      res.on('close', () => {
        if (!res.writableFinished) void end();
      });
      last = last.then(async () => {
        res.writeHead(200, { trailer: 'x-failed' });
        res.flushHeaders();
        const print = (line: string) => res.write(`${line}\n`);
        let ok = false;
        if (checks) ok = await check(checks, print);
        else if (steps++ < STEPS) ok = await step(code, print);
        else
          print(
            `This page has taken its ${STEPS} steps, and this one was not run. Write every check you still have into one file and run them together: qa-browser check <file.mjs>`,
          );
        res.addTrailers({ 'x-failed': ok ? '' : 'yes' });
        res.end();
        clearTimeout(idle);
        idle = setTimeout(() => void end(), IDLE_MS);
      });
    });
  });
  server.listen(file(name, 'sock'));
}

// Starts the session's Chrome and process, and waits until it answers.
async function start(name: string): Promise<void> {
  const open: string[] = [];
  for (const s of sessions())
    if (alive(s.pid)) open.push(s.name);
    else await closeChrome(s);
  if (open.length >= MOST) throw new Error(`${MOST} pages are open already: ${open.join(', ')}. End one you made.`);
  const port = await freePort();
  const chrome = spawnSync(process.env['QA_BROWSER_SELF'] ?? 'qa-browser', {
    env: { ...process.env, QA_BROWSER_PORT: String(port) },
    encoding: 'utf8',
  });
  if (chrome.status !== 0) throw new Error(chrome.stderr);
  const child = spawn(process.execPath, [import.meta.filename, 'serve', name, String(port)], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  writeFileSync(file(name, 'json'), JSON.stringify({ pid: child.pid, port }));
  const until = Date.now() + 20_000;
  while (!existsSync(file(name, 'sock'))) {
    if (Date.now() > until || child.exitCode !== null) throw new Error('its process did not start');
    await pause(50);
  }
}

function send(name: string, method: string, code: string, headers = {}): Promise<boolean> {
  return new Promise((done, reject) => {
    const req = request({ socketPath: file(name, 'sock'), method, headers }, (res) => {
      res.pipe(process.stdout, { end: false });
      res.on('end', () => {
        done(!res.trailers['x-failed']);
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(code);
  });
}

async function main([name = '', what, path = '', ...only]: string[]): Promise<number> {
  const checks = what === '--check';
  if (checks && !existsSync(path)) throw new Error(path ? `there is no file ${path}` : CHECK_HELP);
  if (!/^[\w-]+$/.test(name)) throw new Error(HELP);
  mkdirSync(DIR, { recursive: true });
  const live = sessions().some((s) => s.name === name && alive(s.pid)) && existsSync(file(name, 'sock'));
  if (what === 'end') return !live || (await send(name, 'DELETE', '')) ? 0 : 1;
  const code = checks ? JSON.stringify({ path, only }) : readFileSync(what ?? 0, 'utf8');
  if (!code.trim()) throw new Error(HELP);
  if (!live) {
    await start(name);
    if (!checks)
      console.error(
        `(Its pages' clock runs ${RATE} times as fast: leave it so for clicks, taps and looking. Measuring time, drag, wheel: pace(page, 1).)`,
      );
  }
  return (await send(name, 'POST', code, checks ? { 'x-checks': '1' } : {})) ? 0 : 1;
}

const [mode, ...args] = process.argv.slice(2);
if (mode === 'serve') await serve(args[0] ?? '', Number(args[1]));
else {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    console.error(`qa-browser page: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
