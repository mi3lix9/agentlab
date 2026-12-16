import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSettings, writeSetting } from '#backend/src/features/agent-settings/utils/settings.ts';

const dir = mkdtempSync(join(tmpdir(), 'settings-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the agent's settings file", () => {
  test('reads as empty when there is no file, no name or a broken file', () => {
    expect(readSettings(join(dir, 'missing.json'))).toEqual({});
    expect(readSettings('')).toEqual({});
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{not json');
    expect(readSettings(broken)).toEqual({});
  });

  test('saves one setting and keeps the others, creating the folder', () => {
    const file = join(dir, '.config', 'agent', 'settings.json');
    writeSetting(file, 'code_mode', true);
    writeSetting(file, 'token_efficiency', false);
    writeSetting(file, 'code_mode', false);
    expect(readSettings(file)).toEqual({ code_mode: false, token_efficiency: false });
  });
});
