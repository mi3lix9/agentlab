// The companion's settings: kept in companion.db's settings table, the one place, each read through the settings rule
// (its refused entries left out, else the field's default). The hub and the host change them through the companion's API
// (`patch`, which checks each value); the companion changes its own with `set`. A settings.json an older release left
// behind is taken in once at start, then removed.
import type { Field } from '@agentlab/platform/companion';
import { normalise } from '@agentlab/platform/companion/settings-rule';
import { Context, Effect, Layer } from 'effect';
import { set } from 'evlog/effect';
import { join } from 'node:path';
import { wide } from '@agentlab/platform/log/wide';
import { isRecord } from '@agentlab/platform/utils/json';
import { fileText, pathExists, removeTree } from '@/core/files.ts';
import { CompanionSettingsChanged, CompanionSettingsRefused, UnknownCompanionSetting } from './errors.ts';
import { CompanionsSettingsRepository } from './settings.repository.ts';
import { checked } from './utils/view.ts';

export interface SettingsOptions {
  dir: string; // the companion's data folder, where an older release's settings.json may be
  schema: readonly Field[];
  app?: string; // the chat app's name in the reasons a value is refused with (Slack when none)
}

export const LEFTOVER_FILE = 'settings.json'; // who a change taken in from the file was by

export interface SettingsChange {
  values: Readonly<Record<string, unknown>>;
  by: string;
  ifVersion?: number | undefined;
}

export class CompanionsSettingsService extends Context.Service<
  CompanionsSettingsService,
  {
    readonly value: (key: string) => Effect.Effect<unknown, UnknownCompanionSetting>;
    // the companion's own change of settings it knows; -> void
    readonly set: (values: Readonly<Record<string, unknown>>, by: string) => Effect.Effect<void>;
    // what is saved under a key as it was saved (undefined when nothing is), whether or not a setting names it any more
    readonly stored: (key: string) => Effect.Effect<unknown>;
    // takes a retired key out of the saved settings (an upgrade read it first); -> void
    readonly retire: (keys: readonly string[], by: string) => Effect.Effect<void>;
    // the hub's or the host's change: every key one of its settings and every value checked first; -> the new version
    readonly patch: (
      change: SettingsChange,
    ) => Effect.Effect<number, CompanionSettingsRefused | CompanionSettingsChanged>;
  }
>()('agentlab/companions/CompanionsSettingsService') {
  static make(opts: SettingsOptions) {
    return Effect.gen(function* make() {
      const repo = yield* CompanionsSettingsRepository;
      const path = join(opts.dir, LEFTOVER_FILE);
      let values = (yield* repo.all).values;

      const write = (changes: Readonly<Record<string, unknown>>, by: string, removed: readonly string[] = []) =>
        Effect.gen(function* written() {
          const version = yield* repo.patch(changes, by, removed);
          values = (yield* repo.all).values;
          return version;
        });

      // A settings.json from before the table was the only store: what it holds that the table does not is taken in as a
      // change of its own, read back, and the file removed. A file that is no JSON object is left alone.
      const takeInLeftover = Effect.suspend(() => {
        if (!pathExists(path)) return Effect.void;
        let file: unknown;
        try {
          file = JSON.parse(fileText(path));
        } catch {
          return Effect.void;
        }
        if (!isRecord(file)) return Effect.void;
        const changes = Object.fromEntries(
          Object.entries(file).filter(([k, v]) => !(k in values) || JSON.stringify(values[k]) !== JSON.stringify(v)),
        );
        return Effect.gen(function* takenIn() {
          if (Object.keys(changes).length) yield* write(changes, LEFTOVER_FILE);
          const missing = Object.entries(file).filter(([k, v]) => JSON.stringify(values[k]) !== JSON.stringify(v));
          if (missing.length) return; // not read back as it was: the file stays
          removeTree(path);
        }).pipe(
          wide('companion.settings.adopt', {
            settings: { keys: Object.keys(changes).sort(), by: LEFTOVER_FILE },
          }),
        );
      });

      const value = (key: string) =>
        Effect.gen(function* read() {
          const field = opts.schema.find((f) => f.key === key);
          if (!field) return yield* new UnknownCompanionSetting({ key });
          return normalise(field, key in values ? values[key] : field.default)[0];
        });

      const setOwn = (changes: Readonly<Record<string, unknown>>, by: string) =>
        Object.keys(changes).length
          ? Effect.gen(function* written() {
              const version = yield* write(changes, by);
              yield* set({ settings: { version } });
            }).pipe(wide('companion.settings.set', { settings: { keys: Object.keys(changes).sort(), by } }))
          : Effect.void;

      const stored = (key: string) => Effect.sync(() => values[key]);

      const retire = (keys: readonly string[], by: string) =>
        keys.some((k) => k in values)
          ? Effect.gen(function* retired() {
              const version = yield* write({}, by, keys);
              yield* set({ settings: { version } });
            }).pipe(wide('companion.settings.retire', { settings: { keys: [...keys].sort(), by } }))
          : Effect.void;

      const patch = ({ values: changes, by, ifVersion }: SettingsChange) =>
        Effect.gen(function* patched() {
          const taken: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(changes)) {
            const field = opts.schema.find((f) => f.key === key);
            if (!field) return yield* new CompanionSettingsRefused({ reason: `${key} is not one of its settings` });
            taken[key] = yield* Effect.try({
              try: () => checked(field, value, opts.app),
              catch: (error) => new CompanionSettingsRefused({ reason: `${key}: ${(error as Error).message}` }),
            });
          }
          const current = (yield* repo.all).version;
          if (ifVersion !== undefined && ifVersion !== current)
            return yield* new CompanionSettingsChanged({ version: current });
          if (!Object.keys(taken).length) return current;
          const version = yield* write(taken, by);
          yield* set({ settings: { version } });
          return version;
        }).pipe(wide('companion.settings.patch', { settings: { keys: Object.keys(changes).sort(), by } }));

      yield* takeInLeftover;
      return { value, set: setOwn, stored, retire, patch };
    });
  }

  static layer(opts: SettingsOptions): Layer.Layer<CompanionsSettingsService, never, CompanionsSettingsRepository> {
    return Layer.effect(this, this.make(opts));
  }
}
