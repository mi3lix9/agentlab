// The first start of the TypeScript tools: one step, recorded once in the agent's home.
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { ToolboxMigrateService } from '#backend/src/features/toolbox/index.ts';
import { migrationsFile } from '#backend/src/features/toolbox/utils/migrate.ts';

const toolbox = Effect.runSync(ToolboxMigrateService.make);
const STEPS = toolbox.steps;
const migrate = (...args: Parameters<typeof toolbox.migrate>) => Effect.runSync(toolbox.migrate(...args));

describe('the first start', () => {
  test('drops the Python test venvs once, records it, and keeps every other file', () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    try {
      mkdirSync(join(home, '.cache', 'companion-test', 'helper', 'bin'), { recursive: true });
      writeFileSync(join(home, '.cache', 'companion-test', 'helper', 'bin', 'python'), '');
      mkdirSync(join(home, '.config', 'agent'), { recursive: true });
      writeFileSync(join(home, '.config', 'agent', 't3-update.json'), '{"installed": "0.1.6"}');
      expect(migrate(home)).toEqual(STEPS.map((s) => s.id));
      expect(existsSync(join(home, '.cache', 'companion-test'))).toBe(false);
      expect(readFileSync(join(home, '.config', 'agent', 't3-update.json'), 'utf8')).toBe('{"installed": "0.1.6"}');
      expect(migrate(home)).toEqual([]); // idempotent
      expect(JSON.parse(readFileSync(migrationsFile(home), 'utf8'))).toEqual({ done: STEPS.map((s) => s.id) });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a step that fails is not recorded, so the next start runs it again', () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    try {
      let tries = 0;
      const flaky = {
        id: 'flaky',
        run: () =>
          Effect.sync(() => {
            tries += 1;
            if (tries === 1) throw new Error('disk full');
          }),
      };
      expect(() => migrate(home, [flaky])).toThrow('disk full');
      expect(migrate(home, [flaky])).toEqual(['flaky']);
      expect(migrate(home, [flaky])).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
