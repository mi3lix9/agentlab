// The host's side of the deploys: a job's log (written, appended to, read back by its tail) and agentctl's conversion
// state file; the run itself in a unit is tested with the jobs (tests/backend/jobs/unit/worker.test.ts).
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { DeploysApplierService, UnitLost, UnitNotStarted } from '#backend/src/features/deploys/index.ts';
import { fakeHost } from '#tests/backend/support/host/helpers.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function applier() {
  const data = mkdtempSync(join(tmpdir(), 'deploys-'));
  dirs.push(data);
  const fake = fakeHost({ data });
  return { fake, deploys: DeploysApplierService.make(fake.host) };
}

describe("a job's log", () => {
  test('is written whole, added to, and read back by its last bytes', () => {
    const { deploys } = applier();
    expect(Effect.runSync(deploys.hasLog('manage-1'))).toBe(false);
    expect(Effect.runSync(deploys.log('manage-1', 100))).toBe(''); // no log yet
    Effect.runSync(deploys.writeLog('manage-1', 'one\n'));
    Effect.runSync(deploys.appendLog('manage-1', 'two\nthree\n'));
    expect(Effect.runSync(deploys.hasLog('manage-1'))).toBe(true);
    expect(Effect.runSync(deploys.log('manage-1', 100))).toBe('one\ntwo\nthree\n');
    expect(Effect.runSync(deploys.log('manage-1', 6))).toBe('three\n');
  });
});

describe("a disk conversion's state file", () => {
  test("is agentctl's JSON, or nothing when it is missing or broken", () => {
    const { fake, deploys } = applier();
    expect(Effect.runSync(deploys.conversionState('a'))).toBeUndefined();
    mkdirSync(fake.host.paths.state, { recursive: true });
    writeFileSync(join(fake.host.paths.state, 'convert-a.json'), '{"state":"copying"}');
    writeFileSync(join(fake.host.paths.state, 'convert-b.json'), 'not json');
    expect(Effect.runSync(deploys.conversionState('a'))).toEqual({ state: 'copying' });
    expect(Effect.runSync(deploys.conversionState('b'))).toBeUndefined();
  });
});

describe('what a run fails with', () => {
  test('words the job shows', () => {
    expect(new UnitNotStarted({ why: 'Unit already exists' }).message).toBe('could not start: Unit already exists');
    expect(new UnitLost().message).toBe(
      'stopped without an exit code (did the host restart?); check the log, then try again',
    );
  });
});
