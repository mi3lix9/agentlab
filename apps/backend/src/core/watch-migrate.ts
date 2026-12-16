// The watcher folder's own files held epoch seconds; they hold epoch ms now. Each file is converted once, by the keys
// it names (never by a value's size), after a copy in <watch>/.pre-ms/<file>, and checked by reading it back: every
// converted time equals the old one x 1000 and nothing was added or lost, else the file is put back and the start
// fails. Each is recorded in <watch>/.migrations.json when done. A start that died between writing a file and
// recording it finds the file differing from its copy and records it, never converting twice. usage.json,
// autoheal.jsonl, peek/ and convert-*.json are agentctl's and keep seconds (the features read them at their edge).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { rewriteLines, writeFileAtomic, writeJsonAtomic } from '@agentlab/platform/files';
import { mkdir } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const objects = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);
const toMs = (seconds: unknown): unknown => (typeof seconds === 'number' ? Math.round(seconds * SECOND_MS) : seconds);

// `keys` of `from` made ms; the rest as it is.
function timed(from: Json, keys: readonly string[]): Json {
  const out: Json = { ...from };
  for (const key of keys) if (key in out) out[key] = toMs(out[key]);
  return out;
}

// What one file's conversion does: the document made ms, and every time in it in order (old: seconds, new: ms).
interface Kind {
  convert(doc: unknown): unknown;
  times(doc: unknown): unknown[];
}

const RUN_TIMES = ['at', 'took'] as const;

const cleanup: Kind = {
  convert: (doc) => {
    if (!isObject(doc)) return doc;
    return {
      ...doc,
      ...(Array.isArray(doc['runs'])
        ? { runs: doc['runs'].map((r: unknown) => (isObject(r) ? timed(r, RUN_TIMES) : r)) }
        : {}),
      ...(isObject(doc['preview']) ? { preview: timed(doc['preview'], RUN_TIMES) } : {}),
    };
  },
  times: (doc) => {
    if (!isObject(doc)) return [];
    const runs = [...objects(doc['runs']), ...(isObject(doc['preview']) ? [doc['preview']] : [])];
    return runs.flatMap((r) => RUN_TIMES.map((k) => r[k]));
  },
};

// A machine's context named its two waits in seconds (holdS, clearS); they are holdMs and clearMs now.
const RENAMED: Readonly<Record<string, string>> = { holdS: 'holdMs', clearS: 'clearMs' };
const CONTEXT_TIMES = ['since', 'clearSince'] as const;

function machineOf(machine: Json): Json {
  const context = machine['context'];
  if (!isObject(context)) return machine;
  const out: Json = {};
  for (const [key, value] of Object.entries(context)) {
    if (key in RENAMED) out[RENAMED[key] ?? key] = toMs(value);
    else out[key] = (CONTEXT_TIMES as readonly string[]).includes(key) ? toMs(value) : value;
  }
  return { ...machine, context: out };
}

const alerts: Kind = {
  convert: (doc) => {
    if (!isObject(doc)) return doc;
    const machines = doc['machines'];
    return {
      ...doc,
      ...(isObject(machines)
        ? {
            machines: Object.fromEntries(Object.entries(machines).map(([k, m]) => [k, isObject(m) ? machineOf(m) : m])),
          }
        : {}),
      ...(Array.isArray(doc['notices'])
        ? { notices: doc['notices'].map((n: unknown) => (isObject(n) ? timed(n, ['at']) : n)) }
        : {}),
      ...(isObject(doc['watchdog']) ? { watchdog: timed(doc['watchdog'], ['seen']) } : {}),
    };
  },
  times: (doc) => {
    if (!isObject(doc)) return [];
    const machines = isObject(doc['machines']) ? Object.values(doc['machines']).filter(isObject) : [];
    const contexts = machines.map((m) => m['context']).filter(isObject);
    return [
      ...contexts.flatMap((c) => [c['holdS'] ?? c['holdMs'], c['clearS'] ?? c['clearMs'], c['since'], c['clearSince']]),
      ...objects(doc['notices']).map((n) => n['at']),
      ...(isObject(doc['watchdog']) ? [doc['watchdog']['seen']] : []),
    ];
  },
};

const containers: Kind = {
  convert: (doc) => (isObject(doc) ? timed(doc, ['at']) : doc),
  times: (doc) => (isObject(doc) ? [doc['at']] : []),
};

const event: Kind = {
  convert: (doc) => (isObject(doc) ? timed(doc, ['at']) : doc),
  times: (doc) => (isObject(doc) ? [doc['at']] : []),
};

function checkTimes(kind: Kind, before: unknown, after: unknown, what: string): void {
  const [old, now] = [kind.times(before), kind.times(after)];
  if (old.length !== now.length) throw new Error(`${what}: ${old.length} times became ${now.length}`);
  const wrong = old.filter((t, i) => (typeof t === 'number' ? Math.round(t * SECOND_MS) !== now[i] : t !== now[i]));
  if (wrong.length) throw new Error(`${what}: ${wrong.length} times differ from the old ones x 1000`);
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

// events.jsonl: a line per event, each with its `at`. A line that is not JSON stays as it is.
function convertEvents(path: string, backup: string, what: string): void {
  rewriteLines(path, (lines) => {
    if (existsSync(backup)) {
      const kept = readFileSync(backup, 'utf8').split('\n').filter(Boolean);
      if (kept.length !== lines.length || kept.some((l, i) => l !== lines[i])) return undefined; // converted already
    } else {
      writeFileAtomic(backup, `${lines.join('\n')}\n`, { mode: 0o600 });
    }
    const converted = lines.map((line) => {
      const doc = parse(line);
      return isObject(doc) ? JSON.stringify(event.convert(doc)) : line;
    });
    const [before, after] = [lines.map(parse), converted.map(parse)];
    if (before.length !== after.length) throw new Error(`${what}: ${before.length} lines became ${after.length}`);
    before.forEach((doc, i) => {
      checkTimes(event, doc, after[i], `${what} line ${i + 1}`);
    });
    return converted;
  });
}

function convertJson(path: string, backup: string, kind: Kind, what: string): void {
  const text = readFileSync(path, 'utf8');
  if (existsSync(backup)) {
    if (readFileSync(backup, 'utf8') !== text) return; // converted already
  } else {
    writeFileAtomic(backup, text, { mode: 0o600 });
  }
  const before = JSON.parse(text) as unknown;
  const after = kind.convert(before);
  checkTimes(kind, before, after, what);
  writeJsonAtomic(path, after);
  const back = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  checkTimes(kind, before, back, `${what} read back`);
  if (JSON.stringify(back) !== JSON.stringify(after)) {
    writeFileAtomic(path, text);
    throw new Error(`${what}: the file read back differs from what was written`);
  }
}

interface Step {
  step: string;
  file: string;
  run: (path: string, backup: string) => void;
}

const STEPS: readonly Step[] = [
  {
    step: 'ms-events',
    file: 'events.jsonl',
    run: (p, b) => {
      convertEvents(p, b, 'events.jsonl');
    },
  },
  {
    step: 'ms-cleanup',
    file: 'cleanup.json',
    run: (p, b) => {
      convertJson(p, b, cleanup, 'cleanup.json');
    },
  },
  {
    step: 'ms-alerts',
    file: 'alerts.json',
    run: (p, b) => {
      convertJson(p, b, alerts, 'alerts.json');
    },
  },
  {
    step: 'ms-containers',
    file: 'containers.json',
    run: (p, b) => {
      convertJson(p, b, containers, 'containers.json');
    },
  },
];

const recordedIn = (path: string): Record<string, number> => {
  const raw = parse(existsSync(path) ? readFileSync(path, 'utf8') : '');
  return isObject(raw) ? (raw as Record<string, number>) : {};
};

export interface WatchMigrateApi {
  // Runs every step not recorded yet in the watcher folder; returns the ones it ran. A conversion that fails its check
  // puts the file back and dies (a defect), so the start fails.
  readonly migrate: (watch: string) => Effect.Effect<string[], FsError>;
}

export class WatchMigrate extends Context.Service<WatchMigrate, WatchMigrateApi>()('agentlab/WatchMigrate') {
  static make(): WatchMigrateApi {
    return {
      migrate: (watch) =>
        Effect.gen(function* migrating() {
          const recordPath = join(watch, '.migrations.json');
          const ran: string[] = [];
          yield* mkdir(watch, { recursive: true });
          for (const { step, file, run } of STEPS) {
            if (recordedIn(recordPath)[step]) continue;
            const path = join(watch, file);
            if (existsSync(path)) {
              yield* mkdir(join(watch, '.pre-ms'), { recursive: true, mode: 0o700 });
              yield* Effect.sync(() => {
                run(path, join(watch, '.pre-ms', file));
              });
            }
            yield* Effect.sync(() => {
              writeJsonAtomic(recordPath, { ...recordedIn(recordPath), [step]: Date.now() });
            });
            ran.push(step);
          }
          return ran;
        }),
    };
  }

  static layer: Layer.Layer<WatchMigrate> = Layer.sync(WatchMigrate, () => WatchMigrate.make());
}
