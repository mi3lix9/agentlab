// The files' storage: the uploads and the Linear cache on disk (a folder of bytes with a JSON beside each), and which
// files a board's issues, comments and links show. Reads and writes, no rules; a disk that fails is a defect.
import { readJson, writeFileAtomicEffect, writeJsonAtomicEffect } from '@agentlab/platform/files';
import { mkdir, rm } from '@agentlab/platform/files/fs';
import { and, eq, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { z } from 'zod';
import { Database } from '@/core/database.ts';
import { comments } from '@/features/comments/index.ts';
import { issues, links } from '@/features/issues/index.ts';
import { FilesConfig } from './utils/config.ts';
import { cacheDir, cacheMetaPath, cachePath, evicted, isUploadId, uploadMetaPath, uploadPath } from './utils/paths.ts';
import { Cached, Upload } from './utils/types.ts';

export class FilesRepository extends Context.Service<
  FilesRepository,
  {
    readonly upload: (id: string) => Effect.Effect<{ meta: Upload; bytes: Buffer } | undefined>;
    readonly saveUpload: (id: string, meta: Upload, bytes: Uint8Array) => Effect.Effect<void>;
    readonly cached: (url: string) => Effect.Effect<Cached | undefined>;
    readonly cachedBytes: (meta: Cached) => Effect.Effect<Buffer | undefined>;
    // the cache keeps the newest files within its cap: saving bytes drops the oldest of its own copies
    readonly saveCached: (meta: Cached, bytes?: Uint8Array) => Effect.Effect<void>;
    // a deleted board's uploads and the Linear copies it fetched, off the disk; how many files went
    readonly forgetBoard: (board: string) => Effect.Effect<number>;
    // whether the board's issues, comments or links hold `needle` (a file's address)
    readonly boardShows: (board: string, needle: string) => Effect.Effect<boolean>;
  }
>()('agentlab/files/FilesRepository') {
  static readonly make = Effect.gen(function* make() {
    const db = yield* Database;
    const { dir, cacheMax } = yield* FilesConfig;
    const metaOf = <S extends z.ZodType>(path: string, schema: S): z.output<S> | undefined => {
      try {
        return readJson(path, schema);
      } catch {
        return undefined;
      }
    };
    const bytesAt = (path: string): Buffer | undefined => {
      try {
        return readFileSync(path);
      } catch {
        return undefined;
      }
    };
    const metaNames = (folder: string): string[] => {
      try {
        return readdirSync(folder).filter((n) => n.endsWith('.json'));
      } catch {
        return [];
      }
    };
    const upload = (id: string) =>
      Effect.sync(() => {
        if (!isUploadId(id)) return undefined;
        const meta = metaOf(uploadMetaPath(dir, id), Upload);
        const bytes = meta && bytesAt(uploadPath(dir, id));
        return meta && bytes ? { meta, bytes } : undefined;
      });
    const dropFile = (folder: string, name: string) =>
      Effect.gen(function* dropFile() {
        yield* rm(join(folder, name), { force: true });
        yield* rm(join(folder, `${name}.json`), { force: true });
      });
    // the files of `folder` whose JSON says they belong to `board`, off the disk
    const dropOf = (folder: string, board: string, schema: typeof Upload | typeof Cached) =>
      Effect.gen(function* dropOf() {
        let gone = 0;
        for (const n of metaNames(folder)) {
          if (metaOf(join(folder, n), schema)?.board !== board) continue;
          yield* dropFile(folder, n.slice(0, -'.json'.length));
          gone++;
        }
        return gone;
      });
    const evict = Effect.gen(function* evict() {
      const folder = cacheDir(dir);
      const kept = metaNames(folder)
        .map((n) => metaOf(join(folder, n), Cached))
        .filter((m): m is Cached => m !== undefined);
      for (const m of evicted(kept, cacheMax)) {
        yield* rm(cachePath(dir, m.url), { force: true });
        yield* rm(cacheMetaPath(dir, m.url), { force: true });
      }
    });
    return {
      upload,
      saveUpload: (id, meta, bytes) =>
        Effect.gen(function* saveUpload() {
          yield* mkdir(dir, { recursive: true, mode: 0o700 });
          yield* writeFileAtomicEffect(uploadPath(dir, id), bytes, { mode: 0o600 });
          yield* writeJsonAtomicEffect(uploadMetaPath(dir, id), meta, { mode: 0o600 });
        }).pipe(Effect.orDie),
      cached: (url) => Effect.sync(() => metaOf(cacheMetaPath(dir, url), Cached)),
      cachedBytes: (meta) =>
        meta.upload
          ? Effect.map(upload(meta.upload), (found) => found?.bytes)
          : Effect.sync(() => bytesAt(cachePath(dir, meta.url))),
      saveCached: (meta, bytes) =>
        Effect.gen(function* saveCached() {
          yield* mkdir(cacheDir(dir), { recursive: true, mode: 0o700 });
          if (bytes) yield* writeFileAtomicEffect(cachePath(dir, meta.url), bytes, { mode: 0o600 });
          yield* writeJsonAtomicEffect(cacheMetaPath(dir, meta.url), meta, { mode: 0o600 });
          if (bytes) yield* evict;
        }).pipe(Effect.orDie),
      forgetBoard: (board) =>
        Effect.gen(function* forgetBoard() {
          const uploads = yield* dropOf(dir, board, Upload);
          const cached = yield* dropOf(cacheDir(dir), board, Cached);
          return uploads + cached;
        }).pipe(Effect.orDie),
      boardShows: (board, needle) =>
        Effect.sync(() => {
          const inIssue = db
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.board, board), sql`instr(${issues.body}, ${needle}) > 0`))
            .get();
          if (inIssue) return true;
          const inComment = db
            .select({ id: comments.id })
            .from(comments)
            .innerJoin(issues, eq(comments.issue, issues.id))
            .where(
              and(eq(issues.board, board), eq(comments.deleted, false), sql`instr(${comments.body}, ${needle}) > 0`),
            )
            .get();
          if (inComment) return true;
          const inLinks = db
            .select({ id: links.id })
            .from(links)
            .innerJoin(issues, eq(links.issue, issues.id))
            .where(and(eq(issues.board, board), eq(links.url, needle)))
            .get();
          return inLinks !== undefined;
        }),
    } satisfies FilesRepository['Service'];
  });

  static readonly layer = Layer.effect(this, this.make);
}
