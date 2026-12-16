import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as envfile from '#backend/src/features/agent-settings/utils/envfile.ts';

function file(): string {
  return join(mkdtempSync(join(tmpdir(), 'env-')), 'env');
}

describe('the owner env file', () => {
  test('set and load keep a value exactly, in a private file', () => {
    const f = file();
    const value = 'it\'s $HOME and "quoted" spaces ';
    expect(envfile.set(f, 'API_TOKEN', value)).toEqual({ ok: true, errors: [], count: 1 });
    expect(envfile.load(f)).toEqual({ API_TOKEN: value });
    expect(statSync(f).mode & 0o777).toBe(0o600);
  });

  test.each(['1BAD', 'HAS-DASH', '', 'PATH', 'path', 'LD_PRELOAD', 'AGENTLAB_QUEUE'])(
    '%p is refused and changes nothing',
    (key) => {
      const f = file();
      const r = envfile.set(f, key, 'x');
      expect([r.ok, r.count]).toEqual([false, 0]);
      expect(r.errors.length).toBeGreaterThan(0);
      expect(existsSync(f)).toBe(false);
    },
  );

  test('import reads .env text and says which lines it skipped', () => {
    const f = file();
    const r = envfile.importText(f, '# comment\nexport A=1\nB="two words"\nC=\'3\'\nnot a line\nPATH=/x\n');
    expect(envfile.load(f)).toEqual({ A: '1', B: 'two words', C: '3' });
    expect(r.ok).toBe(false);
    expect(r.count).toBe(3);
    expect(r.errors).toHaveLength(2);
  });

  test('delete, and what the page shows of each value', () => {
    const f = file();
    envfile.set(f, 'SHORT', 'abc');
    envfile.set(f, 'LONG', 'sk-1234567890');
    expect(envfile.masked(f)).toEqual({
      SHORT: { masked: '•••', length: 3 },
      LONG: { masked: '…7890', length: 13 },
    });
    envfile.remove(f, 'SHORT');
    expect(Object.keys(envfile.load(f))).toEqual(['LONG']);
  });

  test('the file is sorted, single-quoted and readable by bash as the Python app wrote it', () => {
    const f = file();
    envfile.save(f, { B: "it's", A: '1' });
    expect(readFileSync(f, 'utf8')).toBe(
      "# Managed by the Accounts page. One variable per line; values are single-quoted.\nexport A='1'\nexport B='it'\\''s'\n",
    );
  });
});
