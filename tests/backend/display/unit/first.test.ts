// A page arrives with the answers it opens with inside it: the ones the API gives this viewer, nothing they may not
// read, nothing that ends the script early, and never waiting for a slow one.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstReads } from '#backend/src/features/display/utils/first-reads.ts';
import { COMPANION, OTHER } from '#tests/backend/support/hub/fixtures.ts';
import { get, proved, testHub, type TestHub } from '#tests/backend/support/hub/harness.ts';

const ADMIN = proved('admin@example.com', '1');
let t: TestHub;
let dir = '';
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hub-first-'));
  writeFileSync(join(dir, 'index.html'), '<html><head><title>Agents</title></head><body></body></html>');
  t = testHub({ HUB_STATIC: dir });
  await t.hub.settings.refreshStates();
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const inside = (html: string): Record<string, unknown> =>
  JSON.parse(/<script type="application\/json" id="hub-first">(.*?)<\/script>/s.exec(html)?.[1] ?? 'null') as Record<
    string,
    unknown
  >;

test('a page has what the API answers its viewer, by path, and is never stored', async () => {
  const page = await get(t, `/companions/${COMPANION}`, ADMIN);
  expect([page.status, page.headers['cache-control']]).toEqual([200, 'no-store']);
  const first = inside(page.body);
  const companion = first[`/api/companions/${COMPANION}`] as { name: string; mine: boolean };
  expect([companion.name, companion.mine]).toEqual([COMPANION, true]);
  const nav = (await get(t, '/api/nav', ADMIN)).json;
  expect(first['/api/nav']).toEqual(nav);
  expect(page.body.match(/<\/script>/g)?.length).toBe(1);
  expect(page.body).toContain('<title>Agents</title>');
});

test("another's companion is inside with its status only, as its API answers", async () => {
  const path = `/api/companions/${OTHER}`;
  const first = inside((await get(t, `/companions/${OTHER}`, ADMIN)).body);
  expect((first[path] as { mine: boolean }).mine).toBe(false);
  expect('settings' in (first[path] as object)).toBe(false);
});

test('a page nobody may read or that is no page of ours still opens, without that answer', async () => {
  const page = await get(t, '/companions/nobody', ADMIN);
  expect(page.status).toBe(200);
  expect('/api/companions/nobody' in inside(page.body)).toBe(false);
  expect((await get(t, '/assets/gone.js', ADMIN)).status).toBe(404);
});

test('a page says whose it is, the same for one viewer only', async () => {
  const whose = async (as: Record<string, string>) =>
    /<meta name="hub-viewer" content="([0-9a-f]{16})">/.exec((await get(t, '/', as)).body)?.[1];
  const mine = await whose(ADMIN);
  expect(mine).toBeDefined();
  expect(await whose(ADMIN)).toBe(mine);
  expect(await whose(proved('sara@example.com', '1'))).not.toBe(mine);
});

test('each page asks for its own answers after the shell’s', () => {
  const own = (path: string) => firstReads(path).slice(5);
  expect(firstReads('/')).toEqual(['/api/nav', '/api/overview', '/api/now', '/api/t3-apps', '/api/docket/boards']);
  expect(own('/companions/')).toEqual(['/api/agents']);
  expect(own('/companions/leaf/history')).toEqual(['/api/companions/leaf']);
  expect(own('/agents/a/accounts')).toEqual(['/api/agents/a', '/api/agents/a/accounts']);
  expect(own('/agents/../x')).toEqual([]);
});
