// image/qa-check.ts (`qa-browser check <file>`): a file of checks over a stand-in for the browser.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runChecks, type Pool } from '#image/qa-check.ts';

const dir = mkdtempSync(join(tmpdir(), 'qa-check-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

let opened: string[] = [];
let closed = 0;
let loads = 0;
let sheets: string[] = [];
let pool: Pool = { tabs: [], open: '' };
beforeEach(() => {
  [opened, closed, loads, sheets, pool] = [[], 0, 0, [], { tabs: [], open: '' }];
});
const done = Promise.resolve();
const browser = {
  opened: (what: string) => opened.push(what),
  newContext: () => {
    const context = {
      setDefaultTimeout: () => {},
      newPage: () => page,
      close: () => {
        closed++;
        return done;
      },
    };
    const page = {
      context: () => context,
      on: () => {},
      url: () => 'http://app/',
      goto: () => Promise.resolve(loads++),
      evaluate: () => Promise.resolve('/list: button "Add"'),
      waitForTimeout: () => done,
      setContent: (html: string) => Promise.resolve(sheets.push(html)),
      screenshot: ({ path }: { path: string }) => {
        writeFileSync(path, 'jpg');
        return done;
      },
    };
    return context;
  },
};
let files = 0;
async function run(checks: string, only: string[] = [], reset = ''): Promise<string> {
  const path = join(dir, `${files++}.mjs`);
  writeFileSync(
    path,
    `export const apps = { head: 'H', base: 'B' };
    export async function open(browser, url, as) { browser.opened(url + as); return (await browser.newContext()).newPage(); }
    ${reset}
    export default (check) => { ${checks} };`,
  );
  const lines: string[] = [];
  await runChecks(browser as never, pool, {
    path,
    only,
    out: join(dir, 'shots'),
    go: () => done,
    pace: () => done,
    log: (line) => lines.push(line),
  });
  return lines.join('\n');
}

describe('a file of checks', () => {
  test('runs on every app and prints one line where they agree, one each where they differ', async () => {
    const said = await run(`
      check('1 same', async () => 7);
      check('2 other', async (page, { app }) => app);
      check('3 quiet', async () => {}, { apps: ['head'] });`);
    expect(said).toContain('ok     1 same: 7  (head = base)\n');
    expect(said).toContain('ok     2 other  (head and base differ)\n         head: head\n         base: base\n');
    expect(said).toContain('ok     3 quiet\n');
    expect(said).toContain('5 of 5 runs ok');
    expect(sheets).toHaveLength(1);
    expect(sheets[0]).toContain('2 other · base');
    expect(existsSync(join(dir, 'shots', 'sheet_1.jpg'))).toBe(true);
  });

  test('a check that fails twice is a failure, one that passes on a new page says what happened before', async () => {
    const said = await run(
      `let tries = 0;
      check('1 wrong', async (page, { same }) => same([1], [2]));
      check('2 flaky', async () => { if (!tries++) throw new Error('late'); return 'fine'; });
      check('3 after', async () => 'ran');`,
    );
    expect(said).toContain('FAILED 1 wrong: FAILED | [ 1 ], not [ 2 ] | failed twice  (head = base)');
    expect(said).toMatch(/ok {5}2 flaky .*\n(.*\n)?.*fine \| passed on a new page at the real clock; before: late/);
    expect(said).toContain('3 after: ran  (head = base)');
    expect(said).toContain('Failed: 1 wrong (head, base)');
  });

  test('a check that did not find something says once what the page had', async () => {
    const said = await run(`
      for (const n of [1, 2]) check('lost ' + n, async () => { throw new Error('Timeout. waiting for button New'); });
      check('wrong', async (page, { same }) => same(1, 2));
      for (let i = 0; i < 6; i++) check('c' + i, async () => i);`);
    expect(said.match(/the page had/g)).toHaveLength(1);
    expect(said).toContain('the page had /list: button "Add"');
  });

  test('many that fail with the same words are tried again once, for all of them', async () => {
    const same = `for (let i = 0; i < 5; i++) check('c' + i, async () => { tries++; if (tries < after) throw new Error('no menu'); }, { apps: ['head'] });
      for (let i = 0; i < 9; i++) check('fine' + i, async () => 1, { apps: ['head'] });`;
    const failed = await run(`let tries = 0; const after = 99; ${same}`);
    expect(failed.match(/failed twice$/gm)).toHaveLength(1);
    expect(failed.match(/not run again: "c0" failed twice/g)).toHaveLength(4);
    expect(failed).toContain('Failed: c0 (head); c1 (head); c2 (head); c3 (head); c4 (head)');
    const passed = await run(`let tries = 0; const after = 6; ${same}`);
    expect(passed.match(/passed on a new page/g)).toHaveLength(5); // the first one passed, so the others got their turn
  });

  test('each line comes as its check ends, before the slow ones are done', async () => {
    const said = await run(`
      check('1 slow', async () => { await new Promise((r) => setTimeout(r, 40)); }, { apps: ['head'] });
      check('2 quick', async () => 'done', { apps: ['head'] });`);
    expect(said.indexOf('2 quick')).toBeLessThan(said.indexOf('1 slow'));
  });

  test('when most checks fail they are not run again: the file is likely wrong', async () => {
    const said = await run(`
      for (let i = 0; i < 6; i++) check('c' + i, async () => { throw new Error('no button'); }, { apps: ['head'] });
      check('fine', async () => 1, { apps: ['head'] });`);
    expect(said).toContain('FAILED c5: FAILED | no button | not run again');
    expect(said).toContain('Most checks failed, which is likely a mistake in the file');
    expect(said).not.toContain('failed twice');
    expect(opened.length).toBeLessThanOrEqual(7);
  });
});

describe('its pages', () => {
  test('are shared by checks of the same kind, loaded again between them, and kept for the next run', async () => {
    const checks = `for (let i = 0; i < 9; i++) check('c' + i, async () => i, { apps: ['head'] }); check('ar', async () => 1, { apps: ['head'], as: 'ar' });`;
    await run(checks);
    expect(opened.filter((o) => o === 'H').length).toBeLessThanOrEqual(3);
    expect(opened.filter((o) => o === 'Har')).toHaveLength(1);
    expect(loads).toBe(10 - opened.length);
    const before = opened.length;
    await run(checks, ['c1']);
    expect(opened).toHaveLength(before);
  });

  test('that no check waits for any more make room for other kinds', async () => {
    await run(`for (let i = 0; i < 20; i++) check('c' + i, async () => i, { apps: ['head'], as: 'user' + i });`);
    expect(opened).toHaveLength(20);
    expect(pool.tabs.length).toBeLessThanOrEqual(6);
    expect(closed).toBe(20 - pool.tabs.length + 1); // and the one the sheets are drawn on
  });

  test('come back with reset instead of a load, and are opened again when it fails or a check asks for it', async () => {
    const reset = (body: string) => `export const reset = async () => { ${body} };`;
    const checks = `for (let i = 0; i < 6; i++) check('c' + i, async () => i, { apps: ['head'] });`;
    await run(checks, [], reset(''));
    expect([loads, opened.length]).toEqual([0, 3]);
    await run(checks, [], reset(`throw new Error('stuck')`));
    expect(opened).toHaveLength(9);
    await run(`check('new', async () => 1, { apps: ['head'], fresh: true });`);
    expect(opened).toHaveLength(10);
  });

  test('are opened again when the file opens them another way', async () => {
    await run(`check('a', async () => 1, { apps: ['head'] });`);
    pool.open = 'another';
    const was = closed;
    await run(`check('a', async () => 1, { apps: ['head'] });`);
    expect(closed).toBe(was + 2); // the page and the one the sheets are drawn on
    expect(opened).toHaveLength(2);
  });
});

test('a file without checks, or a name none has, says so', async () => {
  const why = (ran: Promise<string>) => ran.catch(String);
  expect(await why(run(''))).toContain('the file has no checks');
  expect(await why(run(`check('a', async () => 1)`, ['b']))).toContain('no check has b in its name');
});
