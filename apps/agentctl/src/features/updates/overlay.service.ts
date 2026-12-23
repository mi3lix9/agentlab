// What the update reads of the dependency upgrades' accepted overlay (the launcher applies it, apps/agentctl/launcher/
// overlay.ts; what it takes and why is core/utils/overlay.ts): what the next release would change, the packages the
// overlay left out of the release that runs, and what was said about them.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { manifests } from '@/core/utils/manifests.ts';
import {
  BASE,
  parseOverlay,
  parsePins,
  pinsPath,
  plan,
  saidAbout,
  saidText,
  skippedFor,
  stalePath,
  staleKey,
  type Overlay,
  type Reader,
  type Said,
  type Settled,
} from '@/core/utils/overlay.ts';
import { CHECKOUT, Util, type UtilApi } from '@/core/util.ts';

export interface UpdatesOverlay {
  // what a release of the checkout's HEAD would take of the install's pins and the overlay, read only (nothing is
  // fetched); `before`: the release the install runs now, which seeds the pins when it has none yet
  plan(dir: string, before: string | null): Effect.Effect<Settled>;
  // the packages the overlay's upgrades left out of `release` (built with it), from the lock kept in its BASE
  skippedIn(release: string, dir: string): Effect.Effect<Record<string, string>>;
  // a key for what the overlay leaves out of `release`; null when it leaves nothing out or the release kept no lock
  staleKeyIn(release: string, dir: string): Effect.Effect<string | null>;
  // whether the same leaving-out was said (or the deps job asked) already
  said(dir: string, key: string, what: Said): Effect.Effect<boolean>;
  say(dir: string, key: string, what: Said): Effect.Effect<void>;
}

export class UpdatesOverlayService extends Context.Service<UpdatesOverlayService, UpdatesOverlay>()(
  'agentlab/updates/UpdatesOverlayService',
) {
  static make(util: UtilApi): UpdatesOverlay {
    const overlayOf = (dir: string): Effect.Effect<Overlay | null> =>
      Effect.map(util.readText(join(dir, 'overlay.json')), (text) => (text === undefined ? null : parseOverlay(text)));

    const lockOf = (release: string): Effect.Effect<Buffer | null> =>
      Effect.sync(() => {
        const path = join(release, BASE, 'bun.lock');
        return existsSync(path) ? readFileSync(path) : null;
      });

    const planned = (dir: string, before: string | null): Effect.Effect<Settled> =>
      Effect.gen(function* planning() {
        const overlay = yield* overlayOf(dir);
        const pinned = yield* util.readText(pinsPath(dir));
        const readsBefore = before !== null && (yield* util.isFile(join(before, 'versions.json')));
        return yield* Effect.sync(() => {
          // the commit's files as git has them, byte for byte (the lock is hashed)
          const show: Reader = (rel) => {
            const p = Bun.spawnSync(
              ['git', '-c', `safe.directory=${CHECKOUT}`, '-C', CHECKOUT, 'show', `HEAD:${rel}`],
              {
                stdout: 'pipe',
                stderr: 'ignore',
              },
            );
            return p.success ? p.stdout.toString() : undefined;
          };
          const reader =
            (root: string): Reader =>
            (rel) =>
              existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : undefined;
          const folder = {
            read: reader(dir),
            list: (rel: string) => (existsSync(join(dir, rel)) ? readdirSync(join(dir, rel)) : []),
          };
          return plan({
            commit: show,
            before: readsBefore ? reader(before) : null,
            overlay,
            saved: pinned === undefined ? null : parsePins(pinned),
            names: () => manifests(folder),
          });
        });
      });

    const said = (dir: string, key: string, what: Said): Effect.Effect<boolean> =>
      Effect.map(util.readText(stalePath(dir)), (text) => saidAbout(text, key)[what]);

    return {
      plan: planned,
      skippedIn: (release, dir) =>
        Effect.gen(function* skipping() {
          return skippedFor(yield* overlayOf(dir), yield* lockOf(release));
        }),
      staleKeyIn: (release, dir) =>
        Effect.gen(function* keying() {
          const lock = yield* lockOf(release);
          return lock ? staleKey(yield* overlayOf(dir), lock) : null;
        }),
      said,
      say: (dir, key, what) =>
        Effect.gen(function* saying() {
          const text = yield* util.readText(stalePath(dir));
          yield* Effect.sync(() => {
            mkdirSync(dirname(stalePath(dir)), { recursive: true });
            writeFileSync(stalePath(dir), saidText(text, key, what));
          });
        }),
    };
  }

  static layer: Layer.Layer<UpdatesOverlayService, never, Util> = Layer.effect(
    UpdatesOverlayService,
    Effect.gen(function* made() {
      return UpdatesOverlayService.of(UpdatesOverlayService.make(yield* Util));
    }),
  );
}
