// The first start of the TS companion on what the Python companion left (fixtures/python, written by its own code:
// companion.db with a turn under way, an ended turn with the owner's next message waiting, a review queued while T3 was
// down, the transports' rows; an untaken send.json; an untaken hub ask).
import { COMPANION_DIR, fresh, storedTasks, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { REPO } from '#tests/support/repo.ts';
import { pythonStoreRows } from '#tests/backend/support/companion/db-fixtures.ts';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, spyOn, test } from 'bun:test';
import { CompanionStore } from '@agentlab/platform/companion';
import { eq } from 'drizzle-orm';
import * as cases from '#backend/src/features/cases/utils/cases.ts';
import { asks } from '#backend/src/features/companions/index.ts';
import { COMP, config } from '#tests/backend/support/companion/env.ts';
import { STEPS, backupDir, migrate } from '#tests/backend/support/companion/migration.ts';
import type { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import {
  jobs,
  schema,
  settled,
  store as state,
  tasking as tasks,
  type Json,
} from '#backend/src/features/tasks/index.ts';

const tasksTable = schema.tasks;

const PYTHON = join(REPO, 'tests', 'backend', 'support', 'companion', 'fixtures', 'python');

beforeEach(async () => {
  await fresh();
  spyOn(t3Quiet(), 'snapshot').mockResolvedValue({ typed: null } as t3.Snapshot); // nobody typed in T3
});

function pythonRows(): Record<string, unknown> {
  return pythonStoreRows(join(PYTHON, 'companion.db'));
}

// The store rows that stay store rows, and the task records (task:<id>) that become tasks rows.
function split(rows: Record<string, unknown>): [Record<string, unknown>, Record<string, unknown>] {
  const entries = Object.entries(rows);
  return [
    Object.fromEntries(entries.filter(([k]) => !k.startsWith('task:'))),
    Object.fromEntries(entries.filter(([k]) => k.startsWith('task:')).map(([k, v]) => [k.slice('task:'.length), v])),
  ];
}

test('the Python companion.db opens with its rows kept, its task records folded into tasks, a copy kept aside', () => {
  const dir = mkdtempSync(join(tmpdir(), 'companion-python-'));
  cpSync(join(PYTHON, 'companion.db'), join(dir, 'companion.db'));
  const [kept, records] = split(pythonRows());
  const comp = new CompanionStore({ name: 'leafy', agent: 'agent', dir, schema: config.SCHEMA });
  try {
    expect(comp.storeAll()).toEqual(kept);
    const folded = comp.db
      .select({ id: tasksTable.id, title: tasksTable.title })
      .from(tasksTable)
      .where(eq(tasksTable.followed, true))
      .orderBy(tasksTable.id)
      .all();
    expect(folded).toEqual(
      Object.entries(records)
        .map(([id, r]) => ({ id, title: (r as { title: string }).title }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(existsSync(join(dir, '.pre-ts', '0000_baseline', 'companion.db'))).toBe(true);
    comp.markDone('x');
    expect(comp.done('x')).toBe(true);
  } finally {
    comp.close();
  }
  const again = new CompanionStore({ name: 'leafy', agent: 'agent', dir, schema: config.SCHEMA });
  expect(again.storeAll()).toEqual(kept); // a second start changes nothing
  again.close();
  rmSync(dir, { recursive: true, force: true });
});

test('the first start carries everything in flight into jobs, once, and the companion runs on', async () => {
  state.save(); // no task rows of earlier tests left in the store
  const [rows, records] = split(pythonRows());
  COMP.storePut(rows);
  storedTasks(records as Record<string, Json>);
  cpSync(join(PYTHON, 'asks'), join(COMPANION_DIR, 'asks'), { recursive: true });
  rmSync(join(outbox.outboxFolder(), 'C_TECH-3001'), { recursive: true, force: true });
  cpSync(join(PYTHON, 'outbox'), outbox.outboxFolder(), { recursive: true });
  const asked: string[] = [];
  spyOn(cases, 'ask').mockImplementation((_t, text) => {
    asked.push(text);
    return Promise.resolve();
  });
  spyOn(tasks, 'followUp').mockResolvedValue(undefined);
  const loaded = state.reload(); // as at the start: before any step
  expect(Object.keys(loaded.tasks).sort()).toEqual(['C_TECH:300.1', 'D_OWNER:50.1']);
  expect('review_queue' in loaded).toBe(false);
  try {
    expect(await migrate(STEPS)).toEqual(['ts-review-queue', 'ts-turns', 'ts-outbox', 'ts-hub-asks']);
    await settled();
    const ids = jobs.inlineRuns().map((r) => r.id);
    expect(ids).toContain('review-example-app-12-python');
    expect(ids).toContain('deliver-C_TECH-300.1-1');
    expect(ids).toContain(asks.jobId('python-1764699000'));
    expect(ids).toContain('ask-python-1764699000');
    expect(asked).toEqual(['send it now']); // the owner's message to the case, after the colleague's turn
    expect(state.state.tasks['D_OWNER:50.1']?.queue ?? []).toEqual([]);
    expect('review_queue' in COMP.storeAll()).toBe(false);
    expect(existsSync(join(outbox.outboxFolder(), 'C_TECH-3001', 'send.json'))).toBe(false);
    expect(readdirSync(join(COMPANION_DIR, 'asks')).filter((n) => n.endsWith('.json'))).toEqual([]);
    for (const step of STEPS) {
      expect(COMP.done(step.name)).toBe(true);
      expect(statSync(join(backupDir(step.name), 'companion.db')).mode & 0o777).toBe(0o600);
    }
    const before = jobs.inlineRuns().length;
    expect(await migrate(STEPS)).toEqual([]); // the next start: nothing again
    expect(jobs.inlineRuns()).toHaveLength(before);
    await asks.take('python-1764699000', { type: 'pulls' }); // a resend of the migrated ask is taken once
    await settled();
    expect(jobs.inlineRuns()).toHaveLength(before);
    const kept = COMP.storeAll();
    expect(kept['tg:meta']).toEqual({ offset: 7 });
    expect(kept['wa:sent']).toEqual(['3EB0A1']);
    expect(JSON.parse(readFileSync(join(outbox.outboxFolder(), 'C_TECH-3001', 'receipts.json'), 'utf8'))).toBeArray();
  } finally {
    COMP.storeDelete(Object.keys(rows));
    state.state.tasks = {};
    state.save();
    state.reload();
  }
});
