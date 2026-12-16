import { describe, expect, test } from 'bun:test';
import { lostText } from '#agentctl/src/features/backups/utils/backup.ts';

const lost = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `workspace/db${i}.db`, why: `reason ${i}` }));

describe('a failed backup’s text', () => {
  test('its first line names what failed on its own', () => {
    const [first, ...rest] = lostText([{ name: 'queues/hub', why: 'its dump.rdb is missing' }], 14).split('\n');
    expect(first).toBe('1 of 14 could not be backed up: queues/hub');
    expect(rest).toEqual(['  queues/hub: its dump.rdb is missing']);
  });

  test('it names the first three and counts the rest, the reasons all follow', () => {
    const lines = lostText(lost(5), 20).split('\n');
    expect(lines[0]).toBe(
      '5 of 20 could not be backed up: workspace/db0.db, workspace/db1.db, workspace/db2.db (and 2 more)',
    );
    expect(lines[0]?.length).toBeLessThan(200);
    expect(lines.slice(1)).toEqual(lost(5).map((l) => `  ${l.name}: ${l.why}`));
  });

  test('the first line never ends with a colon or carries a reason', () => {
    const first = lostText(lost(3), 3).split('\n')[0] ?? '';
    expect(first).toBe('3 of 3 could not be backed up: workspace/db0.db, workspace/db1.db, workspace/db2.db');
    expect(first).not.toContain('reason');
  });
});
