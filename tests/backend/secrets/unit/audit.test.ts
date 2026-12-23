// An admin reading a secret's value is written down (who, which secret, from where; never the value), and only of their
// own: another person's companion or channel secret is refused and not written down as read.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMPANION, OTHER } from '#tests/backend/support/hub/fixtures.ts';
import { get, proved, testHub } from '#tests/backend/support/hub/harness.ts';

const ADMIN = { ...proved('admin@example.com', '1'), 'x-forwarded-for': '203.0.113.9' };
const SARA = proved('sara@example.com');
const folders: string[] = [];

afterEach(() => {
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});

function audited(): { file: string; lines: () => Record<string, unknown>[] } {
  const dir = mkdtempSync(join(tmpdir(), 'hub-audit-'));
  folders.push(dir);
  const file = join(dir, 'admin-access.jsonl');
  const lines = (): Record<string, unknown>[] => {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return [];
    }
    return text
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  };
  return { file, lines };
}

const value = (name: string): string => `/api/secrets/value?name=${encodeURIComponent(name)}`;

describe('secret values read on the hub', () => {
  test('each read is one line: who, which secret, from where, when; never the value', async () => {
    const log = audited();
    const t = testHub({ HUB_AUDIT: log.file });
    const hidden = 'x'.repeat(12);
    writeFileSync(join(t.root, 'secrets', 'coolify.token'), hidden);

    const read = await get(t, value('coolify.token'), ADMIN);
    expect([read.status, read.json]).toEqual([200, { value: hidden }]);
    await get(t, value('cloudflare-api.token'), ADMIN);

    const seen = log.lines();
    expect(seen.map((l) => [l['service'], l['action'], l['who'], l['target'], l['from']])).toEqual([
      ['hub', 'secret.read', 'admin@example.com', 'coolify.token', '203.0.113.9'],
      ['hub', 'secret.read', 'admin@example.com', 'cloudflare-api.token', '203.0.113.9'],
    ]);
    expect(typeof seen[0]?.['at']).toBe('string');
    expect(Number.isNaN(Date.parse(String(seen[0]?.['at'])))).toBe(false);
    expect(readFileSync(log.file, 'utf8')).not.toContain(hidden);
    expect(statSync(log.file).mode & 0o077).toBe(0); // no group or other bits
  });

  test("another person's secrets are refused, and a refused or missing read is not a read", async () => {
    const log = audited();
    const t = testHub({ HUB_AUDIT: log.file });
    const theirs = `channels/${OTHER}-telegram/telegram-owner.txt`;
    const companions = `companions/${OTHER}/github-app-key.pem`;
    expect((await get(t, value(theirs), ADMIN)).status).toBe(403);
    expect((await get(t, value(companions), ADMIN)).status).toBe(403);
    expect((await get(t, value('nothing-here.txt'), ADMIN)).status).toBe(404);
    expect((await get(t, value('coolify.token'), SARA)).status).toBe(403); // not an admin
    expect(log.lines()).toEqual([]);
    // an admin's own companion's secrets are theirs to read, and written down like the rest
    expect((await get(t, value(`companions/${COMPANION}/github-app-key.pem`), ADMIN)).status).toBe(200);
    expect(log.lines().map((l) => l['target'])).toEqual([`companions/${COMPANION}/github-app-key.pem`]);
  });

  test('a log that cannot be written shows nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-audit-'));
    folders.push(dir);
    const t = testHub({ HUB_AUDIT: join(dir, 'missing-folder', 'admin-access.jsonl') });
    const read = await get(t, value('coolify.token'), ADMIN);
    expect(read.status).toBe(400);
    expect(read.body).not.toContain('example-token');
    expect(t.logged.join('\n')).toContain('admin audit log');
  });

  test('without HUB_AUDIT nothing is written and nothing changes', async () => {
    const t = testHub();
    const read = await get(t, value('coolify.token'), ADMIN);
    expect([read.status, read.json]).toEqual([200, { value: 'example-token\n' }]);
  });
});
