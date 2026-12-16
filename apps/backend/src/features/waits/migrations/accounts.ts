// One-time steps on the first start of the TypeScript Accounts app, each recorded in <state>/.migrations.json once
// done, so a second start does nothing. What a step rewrites is copied to <state>/.pre-ts/<step>/ first (same mode),
// and an input goes only once its result is written and read back.
//
// Carried over as they are, with no step: the bridge key, the docket-mcp key, settings.json (code mode),
// companions.json, mcp.json, the env file, the onboarding mark. The Python resumer's chats still to be nudged become
// waits with their delayed resume jobs. Of the Python Docket's files only the companion parts are read (its old companion list when
// companions.json was never made from it, the agent's own chats' tools, which chat speaks for which companion); its
// boards (docket.db's cards, the runs/ hand-overs) are not carried over, and none of its files is changed or deleted.
import { existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Queue } from 'bullmq';
import { eq } from 'drizzle-orm';
import { Effect, type Context } from 'effect';
import { z } from 'zod';
import { chmod, copyFile, mkdir, rm } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { SqliteError } from '@agentlab/platform/io/errors';
import { READ_TOOLS, TOOLS } from '@agentlab/core/docket-model';
import { COMPANION_NAME } from '@agentlab/core/names';
import { readSettings, writeSetting } from '@/features/agent-settings/index.ts';
import { records as companions } from '@/features/companions/index.ts';
import type { Ctx } from '@/core/agent-ctx.ts';
import { chats } from '@/features/chats/index.ts';
import type { Db } from '@/core/database.ts';
import { oldGrants } from '@/core/migrate/old-docket.ts';
import { readJsonLoose } from '@agentlab/platform/files';
import { isRecord } from '@agentlab/platform/utils/json';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { writeText } from '@/core/files.ts';
import { MigrationFailed } from '@/core/errors.ts';
import { capitalize } from '@agentlab/core/text-rules';
import { jobId } from '@/features/waits/utils/ids.ts';
import { MAX_TRIES } from '@/features/waits/utils/resume.ts';
import type { WaitsService } from '@/features/waits/service.ts';

type WaitsShape = Context.Service.Shape<typeof WaitsService>;

// The Python era kept epoch seconds.
const fromSeconds = (seconds: number): number => Math.round(seconds * SECOND_MS);

function record(ctx: Ctx): Record<string, string> {
  const got = readJsonLoose(join(ctx.paths.state, '.migrations.json'));
  const out: Record<string, string> = {};
  if (isRecord(got)) for (const [k, v] of Object.entries(got)) if (typeof v === 'string') out[k] = v;
  return out;
}

function done(ctx: Ctx, step: string): void {
  writeText(
    join(ctx.paths.state, '.migrations.json'),
    `${JSON.stringify({ ...record(ctx), [step]: new Date().toISOString() }, null, 2)}\n`,
  );
}

// A copy of path in <state>/.pre-ts/<step>/, with its mode.
export const backup = (ctx: Ctx, step: string, path: string): Effect.Effect<string, FsError> =>
  Effect.gen(function* backingUp() {
    const dir = join(ctx.paths.state, '.pre-ts', step);
    yield* mkdir(dir, { recursive: true, mode: 0o700 });
    const to = join(dir, basename(path));
    yield* copyFile(path, to);
    yield* chmod(to, statSync(path).mode & 0o777);
    return to;
  });

// The Python record: {run: {run, thread, title, stopped, resets_at, due, state, at, tries, note, by}}.
const OldNudge = z.object({
  run: z.string(),
  thread: z.string(),
  title: z.string().catch(''),
  stopped: z.number(),
  resets_at: z.number().nullable().catch(null),
  due: z.number(),
  state: z.string(),
  tries: z.number().int().catch(0),
  by: z.enum(['schedule', 'hub']).catch('schedule'),
});

// The chats the Python resumer still had to nudge (scheduled, or failed and to be tried again) as waits with their
// delayed resume jobs; final ones (sent, dropped, given up) were only shown for three days and are left in the backup.
export const nudgesToJobs = (ctx: Ctx, queue: Queue, waits: WaitsShape): Effect.Effect<number, unknown> =>
  Effect.gen(function* nudging() {
    const path = ctx.paths.oldNudges;
    if (!existsSync(path)) return 0;
    const got = readJsonLoose(path);
    let carried = 0;
    for (const value of isRecord(got) ? Object.values(got) : []) {
      const n = OldNudge.safeParse(value);
      if (!n.success || (n.data.state !== 'scheduled' && n.data.state !== 'failed')) continue;
      const d = n.data;
      const stopped = {
        run: d.run,
        thread: d.thread,
        title: d.title,
        stopped: fromSeconds(d.stopped),
        resets_at: d.resets_at === null ? null : fromSeconds(d.resets_at),
      };
      const kept = { attempts: Math.max(1, MAX_TRIES - d.tries), by: d.by };
      yield* waits.keep(stopped, fromSeconds(d.due), ctx.now(), kept);
      const id = jobId(d.run);
      if (!(yield* Effect.promise(() => queue.getJob(id))))
        return yield* new MigrationFailed({
          step: 'nudges-to-jobs',
          why: `the resume job for ${d.run} was not kept`,
        });
      carried += 1;
    }
    yield* backup(ctx, 'nudges-to-jobs', path);
    yield* rm(path);
    return carried;
  });

// The tools the companion screen had before the MCP server, as the MCP tools that make the same change.
const LEGACY_TOOLS: Record<string, string> = {
  status: 'move_issue',
  priority: 'update_issue',
  labels: 'update_issue',
  estimate: 'update_issue',
  subissues: 'create_sub_issue',
  relations: 'link_issues',
};

// The Python Docket made companions.json from docket-personas.json the first time it read its companions; when it
// never did, this does: each old tool as the MCP tool that makes that change, plus the read tools. Number of companions.
export function companionsFromPersonas(ctx: Ctx): number {
  if (existsSync(ctx.paths.companions) || !existsSync(ctx.paths.oldPersonas)) return 0;
  const old = readJsonLoose(ctx.paths.oldPersonas);
  const rows = (Array.isArray(old) ? old : []).filter(isRecord).map((p) => {
    const had = Array.isArray(p['tools']) ? p['tools'].filter((t) => typeof t === 'string') : [];
    const upgraded = new Set([...READ_TOOLS, ...had.map((t) => LEGACY_TOOLS[t] ?? t)]);
    return { ...p, tools: TOOLS.filter((t) => upgraded.has(t)) };
  });
  writeText(ctx.paths.companions, `${JSON.stringify(rows, null, 1)}\n`);
  return rows.length;
}

// The Docket tools the owner chose for the agent's own chats (docket.json's mcp_tools) as settings.json's
// docket_tools, unless settings.json has them already; whether it changed settings.json. Python read a list with an
// unknown tool as every tool, which is also what no docket_tools means.
export const ownTools = (ctx: Ctx): Effect.Effect<boolean, FsError> =>
  Effect.gen(function* choosing() {
    const old = readJsonLoose(ctx.paths.oldDocketSettings);
    const chosen = isRecord(old) ? old['mcp_tools'] : undefined;
    const known = (t: unknown) => TOOLS.some((k) => k === t);
    if (!Array.isArray(chosen) || !chosen.every(known) || 'docket_tools' in readSettings(ctx.paths.settings))
      return false;
    if (existsSync(ctx.paths.settings)) yield* backup(ctx, 'own-docket-tools', ctx.paths.settings);
    const kept = TOOLS.filter((t) => chosen.includes(t));
    writeSetting(ctx.paths.settings, 'docket_tools', kept);
    return true;
  });

// Which companion each T3 chat speaks for, from the Python docket.db into runs.db, so a companion's chats keep its
// tools and role; number of chats.
export const grantsFromDocket = (ctx: Ctx, db: Db): Effect.Effect<number, SqliteError> =>
  Effect.gen(function* granting() {
    const rows = yield* oldGrants(ctx.paths.oldDocketDb);
    yield* Effect.try({
      try: () => {
        for (const g of rows) {
          const chat = {
            threadId: g.thread,
            purpose: 'bridge' as const,
            personaId: g.companion,
            createdMs: fromSeconds(g.at),
          };
          db.insert(chats).values(chat).onConflictDoNothing().run();
        }
      },
      catch: (cause) => new SqliteError({ op: 'carry grants', path: ctx.paths.runsDb, cause }),
    });
    return rows.length;
  });

export const migrate = (ctx: Ctx, agentQueue: Queue, waits: WaitsShape, db: Db): Effect.Effect<void, unknown> =>
  Effect.gen(function* migrating() {
    const did = record(ctx);
    if (!did['nudges-to-jobs']) {
      const carried = yield* nudgesToJobs(ctx, agentQueue, waits);
      done(ctx, 'nudges-to-jobs');
      if (carried) ctx.log.info(`migrate: ${carried} chats still to be nudged are resume jobs now`);
    }
    if (!did['companions-from-personas']) {
      const made = companionsFromPersonas(ctx);
      done(ctx, 'companions-from-personas');
      if (made) ctx.log.info(`migrate: ${made} companions from docket-personas.json`);
    }
    if (!did['own-docket-tools']) {
      if (yield* ownTools(ctx)) ctx.log.info("migrate: the agent's own chats keep their Docket tools");
      done(ctx, 'own-docket-tools');
    }
    if (!did['grants']) {
      const carried = yield* grantsFromDocket(ctx, db);
      done(ctx, 'grants');
      if (carried) ctx.log.info(`migrate: ${carried} companion chats keep their companion`);
    }
    for (const name of botRecords(ctx, did))
      ctx.log.info(`migrate: companion bot ${name} has its record, @${name} on Docket`);
    if (!did['bridged-threads']) {
      const carried = yield* bridgedFromHost(ctx, db);
      done(ctx, 'bridged-threads');
      yield* rm(ctx.paths.bridgedSeed, { force: true });
      if (carried) ctx.log.info(`migrate: ${carried} chats companion bots started stay theirs on the bridge`);
    }
  });

// The host's list of the chats each companion bot started (agentctl reads them from the bot's own companion.db).
const BridgedSeed = z.record(z.string(), z.array(z.string().min(1).max(200)));

// The chats each companion bot started through the bridge before runs.db kept them, so the bot goes on sending to
// them; one Docket granted to another companion's record stays out. Number of chats.
export const bridgedFromHost = (ctx: Ctx, db: Db): Effect.Effect<number, SqliteError> =>
  Effect.try({
    try: () => {
      const seed = BridgedSeed.safeParse(readJsonLoose(ctx.paths.bridgedSeed));
      if (!seed.success) return 0;
      let carried = 0;
      db.transaction((tx) => {
        for (const [name, threads] of Object.entries(seed.data)) {
          if (!COMPANION_NAME.test(name)) continue;
          const record = companions.ofContainer(ctx, name)?.id;
          for (const thread of threads) {
            const kept = tx.select().from(chats).where(eq(chats.threadId, thread)).get();
            if (kept?.companionId || (kept?.personaId && kept.personaId !== record)) continue;
            if (kept) {
              tx.update(chats).set({ companionId: name }).where(eq(chats.threadId, thread)).run();
            } else {
              const row = {
                threadId: thread,
                purpose: 'bridge' as const,
                companionId: name,
                createdMs: ctx.now(),
              };
              tx.insert(chats).values(row).run();
            }
            carried += 1;
          }
        }
      });
      return carried;
    },
    catch: (cause) => new SqliteError({ op: 'carry bridged threads', path: ctx.paths.runsDb, cause }),
  });

// The display names of the agent's companion bots, from the host's list (the bot's name when it gives none).
function botNames(ctx: Ctx): Record<string, string> {
  const read = readJsonLoose(ctx.paths.liveCompanions);
  const live: unknown = isRecord(read) ? read['companions'] : read;
  const out: Record<string, string> = {};
  for (const x of Array.isArray(live) ? (live as unknown[]) : []) {
    if (isRecord(x) && typeof x['name'] === 'string' && typeof x['display_name'] === 'string') {
      out[x['name']] = x['display_name'];
    }
  }
  return out;
}

// Each companion bot from before records (one `companion edit` never gave a record) gets one, once: it can then be
// mentioned on Docket, with the read tools. A record deleted after that stays deleted. The bots given a record.
export function botRecords(ctx: Ctx, did: Record<string, string>): string[] {
  const names = botNames(ctx);
  const made: string[] = [];
  for (const name of companions.liveBots(ctx)) {
    const step = `bot-record:${name}`;
    if (did[step]) continue;
    if (!companions.ofContainer(ctx, name) && !companions.find(ctx, name)) {
      try {
        const display = names[name] || capitalize(name);
        companions.save(ctx, { name: display, handle: name, container: name, tools: [...READ_TOOLS] });
        made.push(name);
      } catch (error) {
        ctx.log.warn(`migrate: companion bot ${name} gets no record: ${String(error)}`);
      }
    }
    done(ctx, step);
  }
  return made;
}
