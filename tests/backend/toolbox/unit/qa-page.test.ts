// image/qa-page.ts (`qa-browser page <name>`): steps against a page that stays open, over a stand-in for Playwright.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const IMAGE = join(import.meta.dir, '..', '..', '..', '..', 'image');
// a browser whose pages take a picture and whose Chrome ends when it is told to
const PLAYWRIGHT = `exports.chromium = { connectOverCDP: async () => {
  const contexts = []; const left = []; const said = [];
  const context = () => {
    const c = { limit: 45000, pages: () => [page], setDefaultTimeout: (ms) => { c.limit = ms; }, browser: () => browser,
      storageState: async () => 'signed in', newPage: async () => page, close: async () => { contexts.splice(contexts.indexOf(c), 1); } };
    c.newCDPSession = async () => ({ send: async (what, how) => said.push(how?.playbackRate) });
    const page = { on: () => {}, mouse: { down: async () => {}, up: async () => {} }, addInitScript: async () => {}, evaluate: async () => {}, waitForTimeout: async (ms) => said.push('wait ' + ms),
      viewportSize: () => null, url: () => 'http://localhost/open', context: () => c, screenshot: async ({ path }) => require('fs').writeFileSync(path, 'png') };
    contexts.push(c);
    return page;
  };
  const browser = { said, contexts: () => contexts, open: context, newContext: async (o) => { const p = context(); p.made = o; return p.context(); }, on: (name, fn) => left.push(fn), newBrowserCDPSession: async () => ({ send: () => new Promise((done) => setTimeout(done, 200)) }) };
  return browser;
} };`;

let home = '';
let env: Record<string, string | undefined> = {};
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'qa-page-'));
  const playwright = join(home, '.bun/install/global/node_modules/playwright');
  mkdirSync(playwright, { recursive: true });
  writeFileSync(join(playwright, 'index.js'), PLAYWRIGHT);
  writeFileSync(join(home, 'curl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }); // Chrome is up
  writeFileSync(join(home, 'node'), `#!/bin/sh\nexec ${process.execPath} "$@"\n`, { mode: 0o755 });
  env = {
    ...process.env,
    PATH: `${home}:${process.env['PATH'] ?? ''}`,
    HOME: home,
    QA_BROWSER_LIB: IMAGE,
    QA_BROWSER_SLOT: join(home, 'slot'),
    QA_PAGE_DIR: join(home, 'pages'),
  };
});
const left = () => (existsSync(join(home, 'pages')) ? readdirSync(join(home, 'pages')) : []);
const page = async (name: string, step: string, ...args: string[]) => {
  const p = Bun.spawn([join(IMAGE, 'qa-browser'), 'page', name, ...args], {
    env,
    stdin: new Blob([step]),
    stderr: 'pipe',
    timeout: 20_000,
  });
  const [out, err] = await Promise.all([p.stdout.text(), p.stderr.text()]);
  return { out: out.trim(), err, code: await p.exited };
};
afterAll(async () => {
  const open = left().filter((f) => f.endsWith('.json'));
  await Promise.all(open.map((f) => page(f.slice(0, -5), '', 'end')));
  rmSync(home, { recursive: true, force: true });
});

describe('an open page', () => {
  test('keeps what a step puts on state for the next ones, and prints what they log and return', async () => {
    const first = await page('keeps', `state.page = browser.open(); state.n = 1; console.log('open', { n: state.n });`);
    expect(first).toMatchObject({ out: 'open { n: 1 }', code: 0 });
    expect((await page('keeps', 'state.n = n + 1; return page.url()')).out).toBe('http://localhost/open');
    expect((await page('keeps', 'return [n, page.context().limit]')).out).toBe('[ 2, 10000 ]'); // waits are short once open
  });

  test('stays open when a step fails, which says where the page is and shows it', async () => {
    await page('fails', 'state.page = browser.open()');
    const failed = await page('fails', `await Promise.reject(new Error('no such button'))`);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('no such button\nThe page is still open at http://localhost/open, as in ');
    expect(readFileSync(join(home, 'pages', 'fails.png'), 'utf8')).toBe('png');
    expect((await page('fails', 'const x = ;')).code).toBe(1);
    expect((await page('fails', 'return page.url()')).code).toBe(0);
  });

  test('a step on it takes no slot of the scripts, and waits when more steps run than processors', async () => {
    await page('slots', 'state.page = browser.open()');
    // every slot is taken
    const busy = Bun.spawn(
      [
        'bash',
        '-c',
        `for n in {1..64}; do eval "exec $((n + 20))>'${home}/slot-$n'"; flock -n $((n + 20)); done; echo held; sleep 9`,
      ],
      { stdout: 'pipe' },
    );
    const reader = busy.stdout.getReader();
    await reader.read();
    try {
      expect(await page('slots', 'return 1')).toMatchObject({ out: '1', err: '', code: 0 });
    } finally {
      busy.kill();
      await busy.exited;
    }
    env['QA_PAGE_STEPS'] = '1';
    await page('slots2', 'state.page = browser.open()');
    const long = page('slots', `await new Promise((r) => setTimeout(r, 600)); return 'long'`);
    await Bun.sleep(200);
    expect((await page('slots2', 'return 2')).err).toContain('all 1 slots are busy');
    await long;
    delete env['QA_PAGE_STEPS'];
  });

  test('two steps at once run one after the other', async () => {
    await page('order', 'state.seen = []');
    const slow = page('order', `await new Promise((r) => setTimeout(r, 400)); seen.push('slow')`);
    await Bun.sleep(150);
    await page('order', `seen.push('quick')`);
    await slow;
    expect((await page('order', 'return seen')).out).toBe(`[ 'slow', 'quick' ]`);
  });

  test('a sweep hands its cases to tabs side by side, answers in order and goes on after one that fails', async () => {
    await page('sweeps', 'state.page = browser.open(); state.most = 0; state.now = 0; state.made = []');
    const { out, code } = await page(
      'sweeps',
      `const got = await sweep(page, [30, 5, 'bad', 1], async (tab, item) => {
        state.most = Math.max(state.most, ++state.now);
        await new Promise((r) => setTimeout(r, 50 + Number(item === 'bad' ? 0 : item)));
        state.now--;
        if (item === 'bad') throw new Error('no such tree');
        return item * 2;
      }, { at: 2, locale: 'ar', ready: async (tab) => made.push(tab.made) });
      return [got, state.most, browser.contexts().length, made]`,
    );
    expect(code).toBe(0);
    expect(out.replace(/\s+/g, ' ')).toContain(`[ 60, 10, 'FAILED: no such tree', 2 ], 2, 1,`);
    expect(out.match(/storageState: 'signed in', locale: 'ar'/g)).toHaveLength(2);
  });

  test('go moves inside the app, and loads the address when it does not show up or could not be told apart', async () => {
    const step = (shown: boolean, comes: boolean, to = '/two') => `
      globalThis.history = { pushState: (a, b, href) => said.push('move ' + href) };
      globalThis.PopStateEvent ??= Event;
      globalThis.dispatchEvent = () => true;
      const said = [];
      const p = { url: () => 'http://localhost/one', evaluate: async (fn, href) => fn(href), goto: async (href) => said.push('load ' + href) };
      const seen = { first: () => seen, isVisible: async () => ${shown}, waitFor: async () => { if (!${comes} && !said.some((s) => s.startsWith('load'))) throw new Error('late'); } };
      return [await go(p, '${to}', seen), ...said].join(', ')`;
    expect((await page('goes', step(false, true))).out).toBe('moved, move http://localhost/two');
    const late = await page('goes', step(false, false));
    expect(late.out).toBe('loaded, move http://localhost/two, load http://localhost/two');
    expect((await page('goes', step(true, true))).out).toBe('loaded, load http://localhost/two');
    expect((await page('goes', step(false, true, 'http://other.test/'))).out).toBe('loaded, load http://other.test/');
  });

  test('a page of the session has the fast clock, says so once, and takes the pace a step sets', async () => {
    const first = await page(
      'clock',
      `state.page = await (await browser.newContext()).newPage(); await state.page.waitForTimeout(300); return browser.said`,
    );
    expect(first.err).toContain('clock runs 20 times as fast');
    expect(first.out).toBe(`[ undefined, 20, 'wait 15' ]`);
    const next = await page(
      'clock',
      `await pace(page, 1); await page.waitForTimeout(300); return browser.said.slice(3)`,
    );
    expect(next.out).toBe(`[ 1, 'wait 300' ]`);
  });

  test('takes 15 steps, then says to write the rest as checks', async () => {
    env['QA_PAGE_MOST'] = '1';
    await page('many', 'return 1');
    delete env['QA_PAGE_MOST'];
    const over = await page('many', 'return 2');
    expect(over.code).toBe(1);
    expect(over.out).toContain('this one was not run');
    expect(over.out).toContain('qa-browser check');
  });

  test('checks run in a session of their file, and say how they are written without one', async () => {
    const file = join(home, 'all.mjs');
    writeFileSync(
      file,
      `export const apps = { head: 'H' };
      export const open = async (browser) => { const c = await browser.newContext(); const p = await c.newPage(); p.setContent = async () => {}; return { page: p }; };
      export default (check) => { check('1 it is there', async (page, { url }) => url); };`,
    );
    const run = async (...args: string[]) => {
      const p = Bun.spawn([join(IMAGE, 'qa-browser'), 'check', ...args], { env, stderr: 'pipe', timeout: 20_000 });
      const [out, err] = await Promise.all([p.stdout.text(), p.stderr.text()]);
      return { out, err, code: await p.exited };
    };
    expect((await run()).err).toContain('usage: qa-browser check <file.mjs>');
    expect((await run('nowhere.mjs')).err).toContain('there is no file');
    expect((await run(file)).out).toContain('ok     1 it is there: H');
    expect((await run(file, 'other')).out).toContain('no check has other in its name');
  });

  test('a step stopped from outside ends its page, and the next one gets a new page at once', async () => {
    await page('stopped', 'state.old = true');
    const long = Bun.spawn([join(IMAGE, 'qa-browser'), 'page', 'stopped'], {
      env,
      stdin: new Blob([`console.log('started'); await new Promise((r) => setTimeout(r, 5000))`]),
      stdout: 'pipe',
      stderr: 'ignore',
    });
    await long.stdout.getReader().read();
    long.kill();
    await long.exited;
    await Bun.sleep(50); // its Chrome takes longer than that to close
    expect(await page('stopped', 'return typeof state.old')).toMatchObject({ out: 'undefined', code: 0 });
    await Bun.sleep(300);
    expect((await page('stopped', 'return 1')).out).toBe('1'); // the old one took nothing of the new one with it
  });

  test('ends when told, with nothing left behind, and a new one starts from nothing', async () => {
    await page('ends', 'state.n = 1');
    const { pid } = JSON.parse(readFileSync(join(home, 'pages', 'ends.json'), 'utf8')) as { pid: number };
    expect((await page('ends', '', 'end')).code).toBe(0);
    for (let i = 0; i < 40 && existsSync(`/proc/${pid}`); i++) await Bun.sleep(50);
    expect(existsSync(`/proc/${pid}`)).toBe(false);
    expect(left().filter((f) => f.startsWith('ends'))).toEqual([]);
    expect((await page('ends', 'return state.n ?? "new"')).out).toBe('new');
  });

  test('says how it is used without a step', async () => {
    const said = await page('nothing', '');
    expect(said.code).toBe(1);
    expect(said.err).toContain('usage: qa-browser page <name>');
  });
});
