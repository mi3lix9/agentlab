// <data>/secrets (/secrets), each companion's companions/<name>/, each channel's channels/<id>/, the optional extra host
// folder, and their maps.
import { companions, displayName } from '@agentlab/platform/cluster';
import { Cause, Context, Effect, Layer } from 'effect';
import {
  closeSync,
  fchownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { HubBase } from '@/core/base.ts';
import { isFile, keepVersion, readObject, readVersion, versions, writeInPlace } from '@/core/files.ts';
import { SecretRefused } from './errors.ts';
import { expand } from './utils/expand.ts';
import { ownerOf } from './utils/owner.ts';
import type { Extra, MapEntry, SecretRow, SecretsOptions } from './utils/types.ts';

export const EXTRA_PREFIX = 'extra/';
export const VERSIONS_KEPT = 5;
const FILE_OK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const COMPANION_KEY = 'companions/{companion}/';
const CHANNEL_KEY = 'channels/{channel}/';

export class SecretsService extends Context.Service<
  SecretsService,
  {
    readonly root: string;
    readonly extra: Extra;
    readonly path: (name: string) => Effect.Effect<string, SecretRefused>;
    // {file: group} of each secret a companion's owner sets: what it connects the companion to
    readonly companionGroups: () => Record<string, string>;
    // what a chat app's secret file on a channel is, or undefined
    readonly appFile: (file: string) => MapEntry | undefined;
    // the files the companion's channels of `app` can't connect without (the map's required entries of that app) that
    // are unset, on any of them
    readonly missingRequired: (name: string, app: string) => Effect.Effect<string[]>;
    // {file name: what it is}, with {companion} entries spelled out per companion and {channel} entries per channel of
    // their app
    readonly secretsMap: Effect.Effect<Record<string, MapEntry>>;
    readonly all: Effect.Effect<SecretRow[], SecretRefused>;
    readonly value: (name: string) => Effect.Effect<string, SecretRefused>;
    readonly versions: (name: string) => Effect.Effect<string[]>;
    // writes a secret, keeping the old value as a version; false when nothing changed
    readonly save: (name: string, text: string, create?: boolean) => Effect.Effect<boolean, SecretRefused>;
    readonly delete: (name: string) => Effect.Effect<void, SecretRefused>;
    readonly restore: (name: string, version: string) => Effect.Effect<boolean, SecretRefused>;
  }
>()('agentlab/secrets/SecretsService') {
  static make(options: SecretsOptions): Effect.Effect<SecretsService['Service'], never, HubBase> {
    return Effect.gen(function* make() {
      const { cluster, log } = yield* HubBase;
      const { root, map, extra } = options;

      // Secret folders as name prefixes: '', companions/<name>/, channels/<id>/ and extra/.
      const folders = (): string[] => {
        const named = [...companions(cluster()).keys()].map((n) => `companions/${n}/`);
        const channels = cluster().channels.map((c) => `channels/${c.id}/`);
        return ['', ...named, ...channels, ...(extra.folder ? [EXTRA_PREFIX] : [])];
      };
      const rootOf = (folder: string): [string, string] =>
        folder === EXTRA_PREFIX ? [extra.folder, ''] : [root, folder];

      const path = (name: string): Effect.Effect<string, SecretRefused> => {
        const slash = (name || '').lastIndexOf('/');
        const folder = slash < 0 ? '' : name.slice(0, slash + 1);
        const file = name.slice(slash + 1);
        if (!folders().includes(folder) || !FILE_OK.test(file)) {
          return Effect.fail(
            new SecretRefused({
              message: 'Use letters, digits, dots, dashes or underscores (in companions/<name>/ for a companion).',
            }),
          );
        }
        const [base, inner] = rootOf(folder);
        return Effect.succeed(join(base, inner + file));
      };

      const versionsRoot = (name: string): string =>
        join(extra.folder && name.startsWith(EXTRA_PREFIX) ? extra.folder : root, '.versions');
      const versionsFolder = (name: string): string =>
        extra.folder && name.startsWith(EXTRA_PREFIX)
          ? join(versionsRoot(name), name.slice(EXTRA_PREFIX.length))
          : join(versionsRoot(name), name);

      // The current value kept as a version; .versions is created root's alone (0700), like the secrets.
      const keep = (name: string): Effect.Effect<void, SecretRefused> =>
        Effect.gen(function* keeping() {
          const file = yield* path(name);
          yield* Effect.sync(() => {
            mkdirSync(versionsRoot(name), { recursive: true, mode: 0o700 });
            keepVersion(file, versionsFolder(name), VERSIONS_KEPT);
          });
        });

      // The kept versions of secrets whose file is gone (an older hub kept a copy on delete) removed, in `folder`'s
      // .versions; the names of the secrets whose copies went. Links are never followed.
      const purgeOrphans = (folder: string): Effect.Effect<string[]> =>
        Effect.sync(() => {
          const versionsDir = join(folder, '.versions');
          const gone: string[] = [];
          const visit = (rel: string): void => {
            let entries;
            try {
              entries = readdirSync(join(versionsDir, rel), { withFileTypes: true });
            } catch {
              return;
            }
            if (rel && entries.some((e) => e.isFile())) {
              let there = false;
              try {
                there = lstatSync(join(folder, rel)).isFile();
              } catch {
                // no such secret
              }
              if (!there) {
                rmSync(join(versionsDir, rel), { recursive: true, force: true });
                gone.push(rel);
                return;
              }
            }
            for (const e of entries) if (e.isDirectory()) visit(join(rel, e.name));
            if (rel) {
              try {
                rmdirSync(join(versionsDir, rel)); // only an empty folder goes
              } catch {
                // still holds versions
              }
            }
          };
          visit('');
          return gone;
        });

      yield* Effect.gen(function* sweeping() {
        const gone = [...(yield* purgeOrphans(root)), ...(extra.folder ? yield* purgeOrphans(extra.folder) : [])];
        if (gone.length) log.info(`removed the kept versions of ${gone.length} deleted secrets`);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            log.warn(`could not remove the kept versions of deleted secrets: ${Cause.pretty(cause)}`);
          }),
        ),
      );

      const value = (name: string): Effect.Effect<string, SecretRefused> =>
        Effect.flatMap(path(name), (file) => Effect.sync(() => readFileSync(file, 'utf8')));
      const versionsOf = (name: string): Effect.Effect<string[]> => Effect.sync(() => versions(versionsFolder(name)));

      const secretsMap = Effect.sync((): Record<string, MapEntry> => {
        const c = cluster();
        const out: Record<string, MapEntry> = {};
        for (const [key, info] of Object.entries(map)) {
          if (key === '_about') continue;
          if (key.includes('{companion}')) {
            for (const n of companions(c).keys()) {
              out[key.replaceAll('{companion}', n)] = expand(info, n, displayName(c, n)) as MapEntry;
            }
          } else if (key.includes('{channel}')) {
            const { channel_app: app, ...entry } = info;
            for (const ch of c.channels.filter((x) => x.app === app)) out[key.replaceAll('{channel}', ch.id)] = entry;
          } else {
            out[key] = info;
          }
        }
        if (extra.folder && extra.map) {
          for (const [k, v] of Object.entries(readObject(extra.map))) {
            if (k !== '_about' && !k.includes('/')) out[EXTRA_PREFIX + k] = v as MapEntry;
          }
        }
        return out;
      });

      const save = (name: string, text: string, create = false): Effect.Effect<boolean, SecretRefused> =>
        Effect.gen(function* saving() {
          const file = yield* path(name);
          const exists = isFile(file);
          if (create && exists) return yield* new SecretRefused({ message: `${name} already exists.` });
          if (!create && !exists) return yield* new SecretRefused({ message: `${name} does not exist.` });
          if (name.endsWith('.json')) {
            yield* Effect.try({
              try: () => JSON.parse(text) as unknown,
              catch: (error) => new SecretRefused({ message: String(error) }),
            });
          }
          if (exists && (yield* value(name)) === text) return false;
          yield* keep(name);
          yield* Effect.sync(() => {
            mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
            if (exists) {
              writeInPlace(file, text); // same inode, owner and mode: containers bind-mount the file
              return;
            }
            // a new secret, private from the start: 0600, and its reader's own
            const owner = ownerOf(name);
            const fd = openSync(file, 'wx', 0o600);
            try {
              if (owner !== undefined && process.getuid?.() === 0) fchownSync(fd, owner, owner);
              writeSync(fd, text);
            } finally {
              closeSync(fd);
            }
          });
          return true;
        });

      return {
        root,
        extra,
        path,
        companionGroups: () => {
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(map)) {
            if (k.startsWith(COMPANION_KEY) && typeof v.group === 'string')
              out[k.slice(COMPANION_KEY.length)] = v.group;
          }
          return out;
        },
        appFile: (file) => map[CHANNEL_KEY + file],
        missingRequired: (name, app) =>
          Effect.gen(function* missing() {
            const files = Object.entries(map)
              .filter(([k, v]) => k.startsWith(CHANNEL_KEY) && v.required && v.channel_app === app)
              .map(([k]) => k.slice(CHANNEL_KEY.length));
            const ids = cluster()
              .channels.filter((ch) => ch.app === app && ch.attach.some((a) => a.companion === name))
              .map((ch) => ch.id);
            const unset = (id: string, file: string): Effect.Effect<boolean> =>
              Effect.flatMap(path(`channels/${id}/${file}`), (at) =>
                Effect.sync(() => {
                  try {
                    return !readFileSync(at, 'utf8').trim();
                  } catch {
                    return true;
                  }
                }),
              ).pipe(Effect.orElseSucceed(() => true));
            const out: string[] = [];
            for (const file of files) {
              for (const id of ids) {
                if (yield* unset(id, file)) {
                  out.push(file);
                  break;
                }
              }
            }
            return out;
          }),
        secretsMap,
        all: Effect.gen(function* all() {
          const described = yield* secretsMap;
          const names: string[] = [];
          for (const folder of folders()) {
            const [base, inner] = rootOf(folder);
            try {
              names.push(
                ...readdirSync(join(base, inner))
                  .sort()
                  .map((f) => folder + f),
              );
            } catch {
              continue;
            }
          }
          const out: SecretRow[] = [];
          for (const name of names) {
            if (!FILE_OK.test(name.slice(name.lastIndexOf('/') + 1))) continue;
            const file = yield* path(name);
            if (!isFile(file)) continue;
            const info = described[name] ?? {};
            out.push({
              name,
              label: info.label ?? '',
              note: info.note ?? '',
              about: info.about ?? '',
              how: info.how ?? '',
              used_by: info.used_by ?? [],
              apply: info.apply ?? [],
              modified: statSync(file).mtimeMs,
              versions: (yield* versionsOf(name)).length,
              known: Object.hasOwn(described, name),
              group: extra.folder && name.startsWith(EXTRA_PREFIX) ? extra.label : '',
            });
          }
          return out;
        }),
        value,
        versions: versionsOf,
        save,
        delete: (name) =>
          Effect.gen(function* deleting() {
            const file = yield* path(name);
            if (!isFile(file)) return yield* new SecretRefused({ message: `${name} does not exist.` });
            yield* Effect.sync(() => {
              rmSync(file);
              rmSync(versionsFolder(name), { recursive: true, force: true }); // a deleted secret's value goes with it
            });
          }),
        restore: (name, version) =>
          Effect.gen(function* restoring() {
            const text = readVersion(versionsFolder(name), version);
            const file = yield* path(name);
            return yield* save(name, text, !isFile(file));
          }),
      };
    });
  }

  static layer(options: SecretsOptions): Layer.Layer<SecretsService, never, HubBase> {
    return Layer.effect(SecretsService, SecretsService.make(options));
  }
}
