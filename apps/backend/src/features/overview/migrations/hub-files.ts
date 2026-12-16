// The first start of hub v2: what the hub kept in files moves into hub.db, keyed by the person's real email.
//
//   display.json              -> display (keys by id: profile.<id> -> agent:<id>, companion.<id> -> companion:<id>)
//   inbox/<person>.json       -> snoozes
//   notify/<person>.json      -> bark_devices, bark_alerts
//   notify/<person>.log.json  -> notify_log
//   notify/alerts-seen.json   -> sent
//   push/<person>.json        -> push_subscriptions
//
// A per-person file is named by the lossy safe form of an email, so it is matched against the cluster's people (agent
// owners and admins): a file nobody matches stays where it is and is logged, and is tried again at the next start.
// Each file is read back from the database before its import commits, recorded in `imports`, and then moved to
// <data>/.pre-redesign/ (with its path kept), so a second start changes nothing. push/vapid.pem stays where it is,
// byte for byte.
import { mkdir } from '@agentlab/platform/files/fs';
import { replaceFile } from '@agentlab/platform/files/safe';
import type { FsError } from '@agentlab/platform/io/errors';
import type { Logger } from '@agentlab/platform/log';
import { ALERT_KINDS } from '@agentlab/core/host';
import { and, count, eq, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { COMPANION_PARTS, display, displayState, MODES } from '@/features/display/index.ts';
import { snoozes } from '@/features/inbox/index.ts';
import { imports, rowOwners } from '@/features/people/index.ts';
import { barkAlerts, barkDevices, notifyLog, pushSubscriptions, randomText, sent } from '@/features/push/index.ts';
import type { Db } from '@/core/database.ts';
import type { RunApi } from '@/core/runner.ts';
import { errorText } from '@agentlab/platform/utils/text';

export const KEPT_FOLDER = '.pre-redesign';

// A person's file name: the email made safe as a name (it can't reach outside its folder).
export function safeName(person: string): string {
  return person
    .toLowerCase()
    .replace(/[^a-z0-9@._+-]/g, '_')
    .replace(/^\.+/, '');
}

const Seconds = z.number().nonnegative();
const ms = (seconds: number): number => Math.trunc(seconds * 1000);

const DisplayFile = z.object({
  presenting: z.boolean().catch(false),
  items: z.record(z.string(), z.unknown()).catch({}),
});
const SnoozeFile = z.record(z.string(), z.unknown());
const BarkFile = z.object({
  device_key: z.string().catch(''),
  sound: z.string().catch('multiwayinvitation'),
  muted: z.boolean().catch(false),
  min_minutes: z.number().int().catch(1),
  encrypt: z.boolean().catch(false),
  enc_key: z.string().catch(''),
  enc_iv: z.string().catch(''),
  alerts: z.record(z.string(), z.boolean()).catch({}),
  reregister: z.object({ at: Seconds, reason: z.string() }).nullable().catch(null),
});
const LogFile = z.array(
  z.object({
    at: Seconds,
    kind: z.string(),
    profile: z.string().catch(''),
    title: z.string(),
    subtitle: z.string().catch(''),
    body: z.string().catch(''),
    ok: z.boolean(),
    detail: z.string().catch(''),
  }),
);
const PushFile = z.array(
  z.object({ endpoint: z.string(), keys: z.object({ p256dh: z.string(), auth: z.string() }), at: Seconds.catch(0) }),
);
const AlertsFile = z.object({ at: Seconds, ids: z.array(z.string()) });

// The display key an old key becomes, or undefined when it is none of the vocabulary's.
export function displayKey(old: string): string | undefined {
  if (old.startsWith('profile.')) return `agent:${old.slice('profile.'.length)}`;
  if (old.startsWith('companion.')) {
    const name = old.slice('companion.'.length);
    // a companion named like a part of the page shared that part's key: it was always read as the part
    return COMPANION_PARTS.some(([part]) => part === name) ? old : `companion:${name}`;
  }
  return /^(overview|page|agent)\.[a-z]+$/.test(old) || old === 'display' ? old : undefined;
}

export interface ImportOptions {
  db: Db;
  data: string;
  people: () => readonly string[]; // the cluster's people, by email
  log: Logger;
  run: Pick<RunApi, 'sync'>; // a step's writes run inside the database's synchronous transaction
  now?: () => number;
}

// What the import writes through: the database, or the transaction it is in.
type Tx = Pick<Db, 'insert' | 'select'>;
type Kind = 'inbox' | 'notify' | 'log' | 'push';

// What one file becomes: `rows` counts what it holds, and `write` returns how many rows it can read back.
interface Step {
  file: string; // relative to the data folder
  email?: string; // who it is about
  load: (text: string) => { rows: number; write: (db: Tx) => Effect.Effect<number, unknown> };
}

// What a step that does not go through says: the error as it came, for the log line that names the file.
const failed = (cause: unknown): unknown => cause;

// The step for each per-person file kind; `email` is who it is about.
function personStep(kind: Kind, file: string, email: string): Step {
  return {
    file,
    email,
    load: (text) => {
      const raw: unknown = JSON.parse(text);
      if (kind === 'inbox') {
        const parsed = SnoozeFile.parse(raw);
        const rows = Object.entries(parsed).flatMap(([rowKey, until]) =>
          typeof until === 'number' && until > 0 ? [{ email, rowKey, untilMs: ms(until) }] : [],
        );
        return {
          rows: rows.length,
          write: (db) =>
            Effect.try({
              try: () => {
                for (const r of rows) db.insert(snoozes).values(r).onConflictDoNothing().run();
                return db.select({ n: count() }).from(snoozes).where(eq(snoozes.email, email)).get()?.n ?? 0;
              },
              catch: failed,
            }),
        };
      }
      if (kind === 'notify') {
        const s = BarkFile.parse(raw);
        const off = ALERT_KINDS.filter((k) => s.alerts[k] === false);
        return {
          rows: 1 + off.length,
          write: (db) =>
            Effect.try({
              try: () => {
                db.insert(barkDevices)
                  .values({
                    email,
                    deviceKey: s.device_key,
                    sound: s.sound,
                    muted: s.muted,
                    minMinutes: s.min_minutes,
                    encrypt: s.encrypt,
                    encKey: s.enc_key || randomText(),
                    encIv: s.enc_iv || randomText(),
                    reregisterAtMs: s.device_key && s.reregister ? ms(s.reregister.at) : null,
                    reregisterReason: s.device_key && s.reregister ? s.reregister.reason : null,
                  })
                  .onConflictDoNothing()
                  .run();
                for (const kindOff of off) {
                  db.insert(barkAlerts).values({ email, kind: kindOff, on: false }).onConflictDoNothing().run();
                }
                const alerts = db.select({ n: count() }).from(barkAlerts).where(eq(barkAlerts.email, email)).get();
                const device = db.select({ n: count() }).from(barkDevices).where(eq(barkDevices.email, email)).get();
                return (device?.n ?? 0) + (alerts?.n ?? 0);
              },
              catch: failed,
            }),
        };
      }
      if (kind === 'log') {
        const entries = LogFile.parse(raw).toReversed(); // oldest first: the ids run in the order they happened
        return {
          rows: entries.length,
          write: (db) =>
            Effect.try({
              try: () => {
                for (const e of entries)
                  db.insert(notifyLog)
                    .values({ email, atMs: ms(e.at), ...omitAt(e) })
                    .run();
                return db.select({ n: count() }).from(notifyLog).where(eq(notifyLog.email, email)).get()?.n ?? 0;
              },
              catch: failed,
            }),
        };
      }
      const subs = PushFile.parse(raw);
      return {
        rows: subs.length,
        write: (db) =>
          Effect.try({
            try: () => {
              for (const s of subs) {
                db.insert(pushSubscriptions)
                  .values({
                    endpoint: s.endpoint,
                    email,
                    p256dh: s.keys.p256dh,
                    auth: s.keys.auth,
                    createdMs: ms(s.at),
                  })
                  .onConflictDoNothing()
                  .run();
              }
              return (
                db.select({ n: count() }).from(pushSubscriptions).where(eq(pushSubscriptions.email, email)).get()?.n ??
                0
              );
            },
            catch: failed,
          }),
      };
    },
  };
}

function omitAt<T extends { at: number }>(entry: T): Omit<T, 'at'> {
  const { at: _, ...rest } = entry;
  return rest;
}

function displayStep(log: Logger): Step {
  return {
    file: 'display.json',
    load: (text) => {
      const parsed = DisplayFile.parse(JSON.parse(text));
      const rows: { key: string; mode: (typeof MODES)[number] }[] = [];
      for (const [old, mode] of Object.entries(parsed.items)) {
        const key = displayKey(old);
        const valid = MODES.find((m) => m === mode);
        if (key && valid) rows.push({ key, mode: valid });
        else log.warn(`display.json: "${old}" is not a setting any more; left out`);
      }
      return {
        rows: rows.length,
        write: (db) =>
          Effect.try({
            try: () => {
              for (const r of rows) db.insert(display).values(r).onConflictDoNothing().run();
              db.insert(displayState).values({ id: 1, presenting: parsed.presenting }).onConflictDoNothing().run();
              return rows.filter((r) =>
                db
                  .select()
                  .from(display)
                  .where(and(eq(display.key, r.key), eq(display.mode, r.mode)))
                  .get(),
              ).length;
            },
            catch: failed,
          }),
      };
    },
  };
}

function alertsStep(): Step {
  return {
    file: 'notify/alerts-seen.json',
    load: (text) => {
      const seen = AlertsFile.parse(JSON.parse(text));
      return {
        rows: seen.ids.length + 1,
        write: (db) =>
          Effect.try({
            try: () => {
              // the floor (notices older than `at` are done) is kept as the row with no id
              for (const id of ['', ...seen.ids]) {
                db.insert(sent)
                  .values({ kind: 'alert', key: id, atMs: ms(seen.at) })
                  .onConflictDoNothing()
                  .run();
              }
              return db.select({ n: count() }).from(sent).where(eq(sent.kind, 'alert')).get()?.n ?? 0;
            },
            catch: failed,
          }),
      };
    },
  };
}

// The files of a person in `folder` ending in `suffix` (not those `skip` names), as [file name, safe name before it].
function named(folder: string, suffix: string, skip: (file: string) => boolean = () => false): [string, string][] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((f) => f.endsWith(suffix) && !skip(f))
    .sort()
    .map((f) => [f, f.slice(0, -suffix.length)]);
}

// Imports every file of the old layout it can; returns the steps it ran. A file that does not read, or whose rows do not
// read back as many as it held, rolls its own import back, stays where it is and is logged.
export const importHubFiles = (opts: ImportOptions): Effect.Effect<string[], unknown> =>
  Effect.gen(function* importing() {
    const { db, data, log, run } = opts;
    const now = opts.now ?? Date.now;
    const safe = new Map(opts.people().map((e) => [safeName(e), e.toLowerCase()]));
    const steps: Step[] = [];
    const add = (folder: string, suffix: string, kind: Kind, skip?: (file: string) => boolean) => {
      for (const [file, stem] of named(join(data, folder), suffix, skip)) {
        const email = safe.get(stem);
        if (email) steps.push(personStep(kind, `${folder}/${file}`, email));
        else log.warn(`${folder}/${file}: no person of the cluster has this name; left where it is`);
      }
    };
    add('inbox', '.json', 'inbox');
    add('notify', '.json', 'notify', (f) => f.endsWith('.log.json') || f === 'alerts-seen.json');
    add('notify', '.log.json', 'log');
    add('push', '.json', 'push', (f) => f === 'vapid.pem');
    if (existsSync(join(data, 'display.json'))) steps.push(displayStep(log));
    if (existsSync(join(data, 'notify', 'alerts-seen.json'))) steps.push(alertsStep());

    const ran: string[] = [];
    let kept = false;
    for (const step of steps) {
      const name = `import:${step.file}`;
      const imported = yield* Effect.try({
        try: () => db.select().from(imports).where(eq(imports.step, name)).get(),
        catch: failed,
      });
      if (!imported) {
        const outcome = yield* Effect.gen(function* one() {
          const loaded = yield* Effect.try({
            try: () => step.load(readFileSync(join(data, step.file), 'utf8')),
            catch: failed,
          });
          if (!kept) {
            yield* keepCopy(db, data, now());
            kept = true;
          }
          yield* Effect.try({
            try: () => {
              db.transaction((tx) => {
                if (step.email) tx.insert(rowOwners).values({ email: step.email }).onConflictDoNothing().run();
                const found = run.sync(loaded.write(tx));
                if (found < loaded.rows) throw new Error(`${found} rows read back of ${loaded.rows}`);
                tx.insert(imports).values({ step: name, atMs: now() }).run();
              });
            },
            catch: failed,
          });
        }).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            Effect.sync(() => {
              log.error(`${step.file}: not imported (${errorText(error)}); left where it is`);
              return false;
            }),
          ),
        );
        if (!outcome) continue;
        ran.push(name);
      }
      yield* putAside(data, step.file);
    }
    return ran;
  });

// A copy of hub.db as it is, kept before an import changes it (when it had a life before this start).
const keepCopy = (db: Db, data: string, at: number): Effect.Effect<void, unknown> =>
  Effect.gen(function* keeping() {
    const used = yield* Effect.try({ try: () => db.select({ n: count() }).from(imports).get()?.n ?? 0, catch: failed });
    if (!used) return; // nothing was ever imported: hub.db is as new as its migrations made it
    const dir = join(data, 'backups');
    yield* mkdir(dir, { recursive: true, mode: 0o700 });
    yield* Effect.try({ try: () => db.run(sql`vacuum into ${join(dir, `hub-${at}.db`)}`), catch: failed });
  });

// The old file moved to <data>/.pre-redesign/, its path kept.
const putAside = (data: string, file: string): Effect.Effect<void, FsError> =>
  Effect.gen(function* putting() {
    const from = join(data, file);
    if (!existsSync(from)) return;
    const to = join(data, KEPT_FOLDER, file);
    yield* mkdir(dirname(to), { recursive: true });
    replaceFile(from, to);
  });
