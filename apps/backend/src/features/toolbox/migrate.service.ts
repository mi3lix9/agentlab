// What the first start of the TypeScript tools changes in the agent's home, once. Everything else these tools read
// keeps the Python format as is (t3-update.json, tools-updated, the browser tool's handshake cache, the notes blocks in
// CLAUDE.md and AGENTS.md, Codex's config, the throttle spool, docket-mcp-key), so it needs no step here.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJson, writeJsonAtomicEffect } from '@agentlab/platform/files';
import { mkdir, rm } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { logger } from '@agentlab/platform/log';
import { Context, Effect, Layer } from 'effect';
import { Done, migrationsFile, type Step } from './utils/migrate.ts';

const log = logger('migrate');

export class ToolboxMigrateService extends Context.Service<
  ToolboxMigrateService,
  {
    readonly steps: readonly Step[];
    // Runs the steps not yet done, recording each as it finishes -> the ids it ran.
    readonly migrate: <E = never>(home: string, steps?: readonly Step<E>[]) => Effect.Effect<string[], E | FsError>;
  }
>()('agentlab/toolbox/ToolboxMigrateService', {
  make: Effect.sync(() => {
    const steps: Step[] = [
      {
        // `companion test` ran pytest in a virtualenv per companion; it runs `bun test` in the checkout now. A cache:
        // nothing in it is anyone's, so it is removed rather than kept aside.
        id: '0001-drop-python-test-venvs',
        run: (home) =>
          rm(join(home, '.cache', 'companion-test'), { recursive: true, force: true }).pipe(
            // only space is lost when it stays (e.g. a folder root made there): never worth stopping the worker
            Effect.catch((error) =>
              Effect.sync(() => {
                log.warn(`could not remove ~/.cache/companion-test: ${error.message}`);
              }),
            ),
          ),
      },
    ];
    return {
      steps,
      migrate: <E = never>(home: string, run: readonly Step<E>[] = steps) =>
        Effect.gen(function* migrating() {
          const file = migrationsFile(home);
          const done = new Set(existsSync(file) ? (readJson(file, Done)?.done ?? []) : []);
          const ran: string[] = [];
          for (const step of run) {
            if (done.has(step.id)) continue;
            yield* step.run(home);
            done.add(step.id);
            yield* mkdir(dirname(file), { recursive: true, mode: 0o700 });
            yield* writeJsonAtomicEffect(file, { done: [...done] }, { mode: 0o600 });
            log.info(`migrated: ${step.id}`);
            ran.push(step.id);
          }
          return ran;
        }),
    };
  }),
}) {
  static readonly layer: Layer.Layer<ToolboxMigrateService> = Layer.effect(this, this.make);
}
