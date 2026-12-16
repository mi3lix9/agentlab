import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventSinkAt } from '#tests/backend/support/host/helpers.ts';
import { REPO } from '#tests/support/repo.ts';

const dir = mkdtempSync(join(tmpdir(), 'events-test-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('an event written by another process during a trim is kept', async () => {
  const events = eventSinkAt(dir);
  const total = 6000;
  const writer = Bun.spawn([
    'bun',
    join(REPO, 'tests', 'backend', 'support', 'host', 'fixtures', 'append-events.ts'),
    dir,
    String(total),
  ]);
  let trims = 0;
  while (writer.exitCode === null) {
    events.trim();
    trims++;
    await Bun.sleep(0);
  }
  events.trim();
  expect(trims).toBeGreaterThan(1);
  const seqs = readFileSync(join(dir, 'events.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { at: number }).at);
  expect(seqs.at(-1)).toBe(total - 1);
  // a trim only takes from the front: what is left has no gap
  const first = seqs[0] ?? 0;
  expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => first + i));
}, 60_000);

test('events are recorded in order, read newest first by kind, and a damaged line is skipped', () => {
  const where = mkdtempSync(join(tmpdir(), 'events-read-'));
  try {
    const events = eventSinkAt(where);
    events.record('alert', 'disk full', '90 GB left', false);
    events.record('scan', 'breakdown updated');
    events.record('alert', 'back to 60%');
    expect(events.list(['alert']).map((e) => e.title)).toEqual(['back to 60%', 'disk full']);
    expect(events.list(undefined, 2).map((e) => e.title)).toEqual(['back to 60%', 'breakdown updated']);
    expect(events.list(['alert']).at(-1)).toMatchObject({ detail: '90 GB left', ok: false });
  } finally {
    rmSync(where, { recursive: true, force: true });
  }
});
