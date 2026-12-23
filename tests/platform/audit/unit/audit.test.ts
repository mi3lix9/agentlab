// The admin audit log: one JSON line per event, only ever appended, readable by its writer alone.
import { afterAll, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditLine, auditLog, AuditUnavailable, type AuditEvent } from '#packages/platform/src/audit/index.ts';

const dir = mkdtempSync(join(tmpdir(), 'audit-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const event: AuditEvent = {
  service: 'gate',
  action: 'agent.open',
  who: 'admin@example.com',
  target: 'sara',
  owner: 'sara@example.com',
  from: '203.0.113.7',
  host: 'agents.example.com',
};

test('a line names who, what, from where and when, and is one line of JSON', () => {
  const line = auditLine(event, new Date('2026-12-17T10:00:00.000Z'));
  expect(line.endsWith('\n')).toBe(true);
  expect(JSON.parse(line)).toEqual({ at: '2026-12-17T10:00:00.000Z', ...event });
});

test('a newline in a field cannot make a second line, and a long field is cut', () => {
  const line = auditLine({ ...event, from: `1.2.3.4\n{"action":"forged"}`, target: 'x'.repeat(5000) });
  expect(line.trim().split('\n')).toHaveLength(1);
  expect((JSON.parse(line) as { target: string }).target).toHaveLength(200);
});

test('lines are appended to a file made 0600, and what was there stays', () => {
  const file = join(dir, 'admin-access.jsonl');
  const log = auditLog(file);
  writeFileSync(file, '{"earlier":true}\n', { mode: 0o644 });
  if (log) {
    Effect.runSync(log.record(event));
    Effect.runSync(log.record({ ...event, action: 'agent.use' }));
  }
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  expect(lines).toHaveLength(3);
  expect(lines[0]).toBe('{"earlier":true}');
  expect(lines.slice(1).map((l) => (JSON.parse(l) as { action: string }).action)).toEqual(['agent.open', 'agent.use']);

  const fresh = join(dir, 'new.jsonl');
  const made = auditLog(fresh);
  if (made) Effect.runSync(made.record(event));
  expect(statSync(fresh).mode & 0o077).toBe(0);
});

test('no path is no log, and a log that cannot be written says so', () => {
  expect(auditLog('')).toBeUndefined();
  const log = auditLog(join(dir, 'missing', 'admin-access.jsonl'));
  const failed = log ? Effect.runSync(Effect.flip(log.record(event))) : undefined;
  expect(failed).toBeInstanceOf(AuditUnavailable);
});
