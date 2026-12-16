// runs.db's watches with what hangs on them (claims, checks, hits, notices, sign-ins, what the owner approved) and the
// handovers a fix's review asks for: queries only, as rows. The rules (the machines that move a watch, a claim, a fix)
// are utils/store.ts's, which reads and writes through the plain `store` here; the routes read through the Effects.
import { and, desc, eq, isNull, lt, ne } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { handovers, type Handover, type NewHandover } from '@/features/reviews/index.ts';
import {
  watchApprovals,
  watchBatches,
  watchCheckChats,
  watchChecks,
  watchClaims,
  watches,
  watchHits,
  watchNotices,
  watchReads,
  watchRepos,
  watchSignins,
  watchTools,
} from './schema.ts';
import type { RepoConfig } from './utils/spec.ts';

export type WatchRow = typeof watches.$inferSelect;
export type NewWatch = typeof watches.$inferInsert;
export type CheckRow = typeof watchChecks.$inferSelect;
export type NewCheck = typeof watchChecks.$inferInsert;
export type BatchRow = typeof watchBatches.$inferSelect;
export type ChatRow = typeof watchCheckChats.$inferSelect;
export type ClaimRow = typeof watchClaims.$inferSelect;
export type NewClaim = typeof watchClaims.$inferInsert;
export type HitRow = typeof watchHits.$inferSelect;
export type NewHit = typeof watchHits.$inferInsert;
export type SigninRow = typeof watchSignins.$inferSelect;
export type NewSignin = typeof watchSignins.$inferInsert;
export type NoticeRow = typeof watchNotices.$inferSelect;
export type NewNotice = typeof watchNotices.$inferInsert;
export type ToolRow = typeof watchTools.$inferSelect;
export type NewTool = typeof watchTools.$inferInsert;
export type ReadRow = typeof watchReads.$inferSelect;
export type NewRead = typeof watchReads.$inferInsert;
export type WaitingNotice = NoticeRow;
// what an approval keeps beside the thing it approved
export interface Kept {
  approval: string;
  plan: ToolRow['plan'];
  by: string;
  at: number;
}

// What the engine and the machines' moves read and write, synchronously (a step takes a row and saves it in one go).
export interface WatchStore {
  watch: (id: string) => WatchRow | undefined;
  // the newest first
  watches: (limit: number) => WatchRow[];
  watchesIn: (state: WatchRow['state']) => WatchRow[];
  addWatch: (values: NewWatch) => void;
  setWatch: (id: string, set: Partial<WatchRow>) => void;
  watchesOfBatch: (batch: string) => WatchRow[];
  batch: (id: string) => BatchRow | undefined;
  saveBatch: (values: BatchRow) => void;
  checks: (watchId: string) => CheckRow[];
  // the parts of every turn that ran in this chat, oldest first
  checksOnThread: (thread: string) => CheckRow[];
  // the newest check of any watch that ran in a chat
  lastChecked: () => CheckRow | undefined;
  runningChecks: () => CheckRow[];
  checkChatCount: () => number;
  checkChat: (thread: string) => ChatRow | undefined;
  saveCheckChat: (values: ChatRow) => void;
  addCheck: (values: NewCheck) => void;
  dropCheck: (id: string) => void;
  setCheck: (id: string, set: Partial<CheckRow>) => void;
  claims: (watchId: string) => ClaimRow[];
  dropClaims: (watchId: string) => void;
  addClaim: (values: NewClaim) => void;
  setClaim: (id: string, set: Partial<ClaimRow>) => void;
  hits: (watchId: string) => HitRow[];
  hit: (id: string) => HitRow | undefined;
  hitsWithFix: (state: NonNullable<HitRow['fixState']>) => HitRow[];
  // false when the hit was there already
  addHit: (values: NewHit) => boolean;
  setHit: (id: string, set: Partial<HitRow>) => void;
  signin: (server: string) => SigninRow | undefined;
  saveSignin: (values: NewSignin) => void;
  signins: () => SigninRow[];
  addNotice: (values: NewNotice) => void;
  // the notices no companion posted yet, oldest first
  notices: () => NoticeRow[];
  takeNotice: (id: string, at: number) => void;
  repoConfig: (repo: string) => RepoConfig | undefined;
  saveRepo: (repo: string, kept: { config: RepoConfig; by: string; at: number }) => void;
  tool: (key: string) => ToolRow | undefined;
  saveTool: (values: NewTool, kept: Kept) => void;
  read: (key: string) => ReadRow | undefined;
  saveRead: (values: NewRead, kept: Kept) => void;
  // the approvals older than `before` forgotten
  sweepApprovals: (before: number) => void;
  // false when that approval was used already
  useApproval: (id: string, at: number) => boolean;
  handover: (id: string) => Handover | undefined;
  addHandover: (values: NewHandover) => void;
  setHandover: (id: string, set: Partial<Handover>) => void;
}

export class WatchesRepository extends Context.Service<
  WatchesRepository,
  {
    readonly store: WatchStore;
    readonly get: (id: string) => Effect.Effect<WatchRow | undefined>;
    // the newest watches first
    readonly all: (limit?: number) => Effect.Effect<WatchRow[]>;
    // each repository's own watch window in hours (what a watch of it starts with when none is asked for)
    readonly repoHours: () => Effect.Effect<Record<string, number>>;
    // the notices no companion posted yet, oldest first
    readonly waiting: () => Effect.Effect<WaitingNotice[]>;
    // a companion posted it
    readonly taken: (id: string, at: number) => Effect.Effect<void>;
  }
>()('agentlab/watches/WatchesRepository', {
  make: Effect.map(Database, (db) => {
    const store: WatchStore = {
      watch: (id) => db.select().from(watches).where(eq(watches.id, id)).get(),
      watches: (limit) => db.select().from(watches).orderBy(desc(watches.created)).limit(limit).all(),
      watchesIn: (state) => db.select().from(watches).where(eq(watches.state, state)).all(),
      addWatch: (values) => {
        db.insert(watches).values(values).run();
      },
      setWatch: (id, set) => {
        db.update(watches).set(set).where(eq(watches.id, id)).run();
      },
      watchesOfBatch: (batch) =>
        db.select().from(watches).where(eq(watches.batch, batch)).orderBy(watches.created).all(),
      batch: (id) => db.select().from(watchBatches).where(eq(watchBatches.id, id)).get(),
      saveBatch: (values) => {
        db.insert(watchBatches).values(values).onConflictDoUpdate({ target: watchBatches.id, set: values }).run();
      },
      checks: (watchId) =>
        db.select().from(watchChecks).where(eq(watchChecks.watchId, watchId)).orderBy(watchChecks.at).all(),
      checksOnThread: (thread) =>
        db.select().from(watchChecks).where(eq(watchChecks.thread, thread)).orderBy(watchChecks.at).all(),
      lastChecked: () =>
        db.select().from(watchChecks).where(ne(watchChecks.thread, '')).orderBy(desc(watchChecks.at)).limit(1).get(),
      runningChecks: () => db.select().from(watchChecks).where(eq(watchChecks.state, 'running')).all(),
      checkChatCount: () => db.select().from(watchCheckChats).all().length,
      checkChat: (thread) => db.select().from(watchCheckChats).where(eq(watchCheckChats.thread, thread)).get(),
      saveCheckChat: (values) => {
        db.insert(watchCheckChats)
          .values(values)
          .onConflictDoUpdate({ target: watchCheckChats.thread, set: values })
          .run();
      },
      addCheck: (values) => {
        db.insert(watchChecks).values(values).run();
      },
      dropCheck: (id) => {
        db.delete(watchChecks).where(eq(watchChecks.id, id)).run();
      },
      setCheck: (id, set) => {
        db.update(watchChecks).set(set).where(eq(watchChecks.id, id)).run();
      },
      claims: (watchId) => db.select().from(watchClaims).where(eq(watchClaims.watchId, watchId)).all(),
      dropClaims: (watchId) => {
        db.delete(watchClaims).where(eq(watchClaims.watchId, watchId)).run();
      },
      addClaim: (values) => {
        db.insert(watchClaims).values(values).run();
      },
      setClaim: (id, set) => {
        db.update(watchClaims).set(set).where(eq(watchClaims.id, id)).run();
      },
      hits: (watchId) => db.select().from(watchHits).where(eq(watchHits.watchId, watchId)).all(),
      hit: (id) => db.select().from(watchHits).where(eq(watchHits.id, id)).get(),
      hitsWithFix: (state) => db.select().from(watchHits).where(eq(watchHits.fixState, state)).all(),
      addHit: (values) => db.insert(watchHits).values(values).onConflictDoNothing().run().changes > 0,
      setHit: (id, set) => {
        db.update(watchHits).set(set).where(eq(watchHits.id, id)).run();
      },
      signin: (server) => db.select().from(watchSignins).where(eq(watchSignins.server, server)).get(),
      saveSignin: (values) => {
        db.insert(watchSignins).values(values).onConflictDoUpdate({ target: watchSignins.server, set: values }).run();
      },
      signins: () => db.select().from(watchSignins).all(),
      addNotice: (values) => {
        db.insert(watchNotices).values(values).run();
      },
      notices: () =>
        db.select().from(watchNotices).where(isNull(watchNotices.taken)).orderBy(watchNotices.created).all(),
      takeNotice: (id, at) => {
        db.update(watchNotices)
          .set({ taken: at })
          .where(and(eq(watchNotices.id, id), isNull(watchNotices.taken)))
          .run();
      },
      repoConfig: (repo) => db.select().from(watchRepos).where(eq(watchRepos.repo, repo)).get()?.config,
      saveRepo: (repo, kept) => {
        db.insert(watchRepos)
          .values({ repo, ...kept })
          .onConflictDoUpdate({ target: watchRepos.repo, set: kept })
          .run();
      },
      tool: (key) => db.select().from(watchTools).where(eq(watchTools.key, key)).get(),
      saveTool: (values, kept) => {
        db.insert(watchTools).values(values).onConflictDoUpdate({ target: watchTools.key, set: kept }).run();
      },
      read: (key) => db.select().from(watchReads).where(eq(watchReads.key, key)).get(),
      saveRead: (values, kept) => {
        db.insert(watchReads).values(values).onConflictDoUpdate({ target: watchReads.key, set: kept }).run();
      },
      sweepApprovals: (before) => {
        db.delete(watchApprovals).where(lt(watchApprovals.at, before)).run();
      },
      useApproval: (id, at) => db.insert(watchApprovals).values({ id, at }).onConflictDoNothing().run().changes === 1,
      handover: (id) => db.select().from(handovers).where(eq(handovers.id, id)).get(),
      addHandover: (values) => {
        db.insert(handovers).values(values).onConflictDoNothing().run();
      },
      setHandover: (id, set) => {
        db.update(handovers).set(set).where(eq(handovers.id, id)).run();
      },
    };
    return {
      store,
      get: (id) => Effect.sync(() => store.watch(id)),
      all: (limit = 30) => Effect.sync(() => store.watches(limit)),
      repoHours: () =>
        Effect.sync(() =>
          Object.fromEntries(
            db
              .select()
              .from(watchRepos)
              .all()
              .map((r) => [r.repo, r.config.hours]),
          ),
        ),
      waiting: () => Effect.sync(() => store.notices()),
      taken: (id, at) =>
        Effect.sync(() => {
          store.takeNotice(id, at);
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
