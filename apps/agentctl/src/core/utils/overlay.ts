// This install's dependency versions taken into a release: the launcher (cli/agentctl) runs the overlay script
// (apps/agentctl/launcher/overlay.ts) on the release it builds, before installing it. The image and build pins
// (versions.json) and Bun are the install's own state (<data>/state/deps/pins.json): a pull brings code, never other
// versions of them. Only the dependency upgrades move them (apps/backend/src/features/deps, which takes versions at least
// 7 days old and keeps what passes as the accepted overlay in <data>/state/deps/overlay). So a release's pins are the
// commit's list of pins (one it adds starts at the commit's version, one it drops goes), each at the install's version,
// the accepted overlay over those; Bun never below the commit's, which the code needs. Packages follow the commit's
// bun.lock (code and lock go together), the overlay's manifests and lock only when it was made against that very lock;
// else they are left out and the deps job runs again. The pins then roll out through the health-checked deploy
// (rollout.service.ts), which holds what fails. The commit's own dependency files are kept in the release's BASE folder,
// so the next deps run accepts everything it differs from them.
// Pure and Node built-ins only (it lives in core/utils so the launcher's script can reach it): the script runs before the
// release has its packages, and reads and writes the files this decides on (it gets what it read as arguments, and
// answers what to write).
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { manifests, type Files } from './manifests.ts';

// The commit's own dependency files in a release built with an overlay (apps/backend/src/features/deps' accept() reads them).
export const BASE = '.deps-base';
// This install's pins, beside the overlay folder: written each time the launcher builds a release.
export const PINS = 'pins.json';

export interface Overlay {
  baseLock: string; // sha256 of the commit's bun.lock it was made against, as upgrade.ts's accept() hashes it
  npm: Record<string, string>;
  bun: string | null;
  images: Record<string, string>;
  builds: Record<string, string>;
}

export interface Pins {
  images: Record<string, string>;
  builds: Record<string, string>;
  bun: string;
}

export type Reader = (rel: string) => string | undefined;

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

// The line for packages left out because the overlay was made against another bun.lock.
export function stale(npm: Record<string, string>): string {
  const names = Object.entries(npm)
    .map(([name, to]) => `${name} ${to}`)
    .join(', ');
  return (
    `deps: main's bun.lock moved on since the upgrades were accepted: the package upgrades (${names}) are skipped ` +
    'and the next deps run makes them again; the image, build and Bun pins still apply'
  );
}

export function lockHash(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// The overlay as overlay.json says it, with what it leaves out empty.
export function parseOverlay(text: string): Overlay {
  const got = JSON.parse(text) as Partial<Overlay>;
  return {
    baseLock: got.baseLock ?? '',
    npm: got.npm ?? {},
    bun: got.bun ?? null,
    images: got.images ?? {},
    builds: got.builds ?? {},
  };
}

export const pinsPath = (dir: string): string => join(dirname(dir), PINS);

export function parsePins(text: string): Pins {
  const got = JSON.parse(text) as Partial<Pins>;
  return { images: got.images ?? {}, builds: got.builds ?? {}, bun: got.bun ?? '' };
}

// The pins of a tree (versions.json and .bun-version), or null when it has none.
export function pinsOf(file: Reader): Pins | null {
  const text = file('versions.json');
  if (text === undefined) return null;
  const v = JSON.parse(text) as Partial<Pins>;
  return { images: v.images ?? {}, builds: v.builds ?? {}, bun: (file('.bun-version') ?? '').trim() };
}

// An image reference's or a build pin's version: traefik:v3.8.0 -> v3.8.0, 0.4.2@sha256:... -> 0.4.2.
export function short(version: string): string {
  const named = version.split('@')[0] ?? version;
  return named.includes(':') ? named.slice(named.lastIndexOf(':') + 1) : named;
}

// a >= b for x.y.z versions.
function atLeast(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map((n) => Number.parseInt(n, 10) || 0));
  for (let i = 0; i < 3; i++) if ((x?.[i] ?? 0) !== (y?.[i] ?? 0)) return (x?.[i] ?? 0) > (y?.[i] ?? 0);
  return true;
}

// The install's pins for a commit: the commit names which pins there are, the install's versions win, the accepted
// overlay over them; Bun never below the commit's.
export function settle(commit: Pins, local: Pins | null, overlay: Overlay | null): Pins {
  const pick = (kind: 'images' | 'builds'): Record<string, string> =>
    Object.fromEntries(
      Object.entries(commit[kind]).map(([name, v]) => [name, overlay?.[kind][name] ?? local?.[kind][name] ?? v]),
    );
  const bun = overlay?.bun ?? (local?.bun || commit.bun);
  return { images: pick('images'), builds: pick('builds'), bun: atLeast(bun, commit.bun) ? bun : commit.bun };
}

// What a release whose bun.lock is `lock` takes of the overlay: all of it when it was made against that lock, else
// all but the packages (their manifests and lock were made against another lock), which are `skipped`.
export function fit(overlay: Overlay, lock: string | Uint8Array): { take: Overlay; skipped: Record<string, string> } {
  if (overlay.baseLock === lockHash(lock)) return { take: overlay, skipped: {} };
  return { take: { ...overlay, npm: {} }, skipped: overlay.npm };
}

// "deps: <name> <from> -> <to>" for each pin, Bun and package that differs from what the install ran before. `names`:
// the manifests of the overlay folder, read only when a package moved.
export function changes(
  was: Pins,
  now: Pins,
  npm: Record<string, string>,
  before: Reader,
  names: () => string[],
): string[] {
  const lines: string[] = [];
  const line = (name: string, from: string | undefined, to: string): void => {
    if (from !== to) lines.push(`deps: ${name} ${from === undefined ? '(new)' : short(from)} -> ${short(to)}`);
  };
  for (const [name, to] of Object.entries(now.images)) line(name, was.images[name], to);
  for (const [name, to] of Object.entries(now.builds)) line(name, was.builds[name], to);
  if (was.bun) line('bun', was.bun, now.bun);
  for (const [name, to] of Object.entries(npm)) {
    let from: string | undefined;
    for (const rel of names()) {
      const got = before(rel);
      const m = (got ? JSON.parse(got) : {}) as Manifest;
      from ??= m.dependencies?.[name] ?? m.devDependencies?.[name];
    }
    line(name, from, to);
  }
  return lines;
}

const DEPENDENCY_KINDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

// The release's manifest with the overlay's version of each upgraded package, and nothing else of the overlay's (its
// snapshot is older than the commit: its exports, scripts and members must not replace the commit's).
export function withUpgrades(release: string, snapshot: string | undefined, npm: Record<string, string>): string {
  const own = JSON.parse(release) as Record<string, Record<string, string> | undefined>;
  const upgraded = snapshot === undefined ? {} : (JSON.parse(snapshot) as typeof own);
  for (const kind of DEPENDENCY_KINDS) {
    const deps = own[kind];
    if (!deps) continue;
    for (const name of Object.keys(deps)) if (name in npm) deps[name] = upgraded[kind]?.[name] ?? npm[name] ?? '';
  }
  return `${JSON.stringify(own, null, 2)}\n`;
}

export interface Settled {
  pins: Pins | null; // null: the commit has no versions.json
  take: Overlay | null; // what of the overlay goes in
  lines: string[];
}

// What a plan works from, all read before it starts.
export interface PlanInput {
  commit: Reader; // the commit's tree
  before: Reader | null; // the release the install runs now (none: the commit's own), which seeds the pins when it has none yet
  overlay: Overlay | null; // overlay.json of the accepted overlay folder
  saved: Pins | null; // the install's pins.json
  names: () => string[]; // the manifests of the overlay folder
}

// What a release of the commit `input.commit` reads gets.
export function plan(input: PlanInput): Settled {
  const { commit, before, overlay, saved, names } = input;
  const own = pinsOf(commit);
  const local = saved ?? (before ? pinsOf(before) : null);
  const { take, skipped } = overlay ? fit(overlay, commit('bun.lock') ?? '') : { take: null, skipped: {} };
  if (!own) return { pins: null, take, lines: [] };
  const pins = settle(own, local, take);
  const was = (before ? pinsOf(before) : null) ?? local ?? own;
  const lines = [
    ...(Object.keys(skipped).length ? [stale(skipped)] : []),
    ...changes(was, pins, take?.npm ?? {}, before ?? commit, names),
  ];
  return { pins, take, lines };
}

// The packages the overlay's upgrades left out of a release built with it, from the lock kept in its BASE (null: none kept).
export function skippedFor(overlay: Overlay | null, lock: Uint8Array | null): Record<string, string> {
  if (!overlay || !lock) return {};
  return fit(overlay, lock).skipped;
}

// What was said about packages left out, kept beside the overlay: the same leaving-out is said once, and the deps job
// is asked once to make them again, not on every deploy that follows (each would say it again, and a job that restarts
// with every deploy never finishes).
export const STALE = 'stale.json';
export const STALE_LINE = "deps: main's bun.lock moved on";
export type Said = 'reported' | 'asked';

export const stalePath = (dir: string): string => join(dirname(dir), STALE);

// What stale.json says was said about `key`.
export function saidAbout(text: string | undefined, key: string): Record<Said, boolean> {
  try {
    const got = JSON.parse(text ?? '') as { key?: string } & Partial<Record<Said, boolean>>;
    if (got.key === key) return { reported: got.reported === true, asked: got.asked === true };
  } catch {
    // none yet, or one that can't be read: nothing was said
  }
  return { reported: false, asked: false };
}

// stale.json after `what` was said about `key`.
export function saidText(text: string | undefined, key: string, what: Said): string {
  return `${JSON.stringify({ key, ...saidAbout(text, key), [what]: true })}\n`;
}

// A key for what the overlay leaves out of a release with bun.lock `lock`: the packages and both locks; null when it
// leaves nothing out.
export function staleKey(overlay: Overlay | null, lock: string | Uint8Array): string | null {
  const { skipped } = overlay ? fit(overlay, lock) : { skipped: {} };
  if (!overlay || !Object.keys(skipped).length) return null;
  return lockHash(JSON.stringify([overlay.baseLock, lockHash(lock), skipped]));
}

export interface ApplyOptions {
  before?: string; // the release the install runs now
  record?: boolean; // keep the pins as this install's (the launcher; the deps job's trial base does not)
}

// What the launcher reads before it decides what goes into a release.
export interface ApplyInput {
  release: Files; // the release tree
  overlay: Overlay | null;
  saved: Pins | null;
  before: Reader | null;
  names: () => string[]; // the manifests of the overlay folder
  overlayFile: Reader; // a file of the overlay folder
  said: string | undefined; // stale.json
  record: boolean;
}

// One file the launcher puts in place: a copy of another, or a text.
export type Op = { copy: [from: string, to: string] } | { write: [path: string, text: string] };

export interface Applying {
  lines: string[]; // what changed for the install (the stale line first when the packages were left out)
  ops: Op[];
}

// The install's pins and the overlay in `dir` taken into the release tree `release`: the lines of what changed for the
// install, and the files to put in place.
export function applying(release: string, dir: string, input: ApplyInput): Applying {
  const file: Reader = (rel) => input.release.read(rel);
  const { pins, take, lines } = plan({
    commit: file,
    before: input.before,
    overlay: input.overlay,
    saved: input.saved,
    names: input.names,
  });
  if (!pins) return { lines, ops: [] };
  const ops: Op[] = [];
  const stale = input.record ? staleKey(input.overlay, file('bun.lock') ?? '') : null;
  const own = pinsOf(file);
  const versionsChanged =
    JSON.stringify({ images: pins.images, builds: pins.builds }) !==
    JSON.stringify({ images: own?.images, builds: own?.builds });
  const bunChanged = pins.bun !== own?.bun;
  const npmChanged = Object.keys(take?.npm ?? {}).length > 0;
  if (versionsChanged || bunChanged || npmChanged || take) {
    for (const rel of [...manifests(input.release), 'bun.lock', '.bun-version', 'versions.json']) {
      if (file(rel) === undefined) continue;
      ops.push({ copy: [join(release, rel), join(release, BASE, rel)] });
    }
  }
  if (versionsChanged) {
    const versions = JSON.parse(file('versions.json') ?? '{}') as Record<string, unknown>;
    const text = `${JSON.stringify({ ...versions, images: pins.images, builds: pins.builds }, null, 2)}\n`;
    ops.push({ write: [join(release, 'versions.json'), text] });
  }
  if (bunChanged) ops.push({ write: [join(release, '.bun-version'), `${pins.bun}\n`] });
  if (npmChanged) {
    const npm = take?.npm ?? {};
    for (const rel of manifests(input.release)) {
      const own = file(rel);
      if (own !== undefined) ops.push({ write: [join(release, rel), withUpgrades(own, input.overlayFile(rel), npm)] });
    }
    ops.push({ copy: [join(dir, 'bun.lock'), join(release, 'bun.lock')] });
  }
  if (input.record) {
    ops.push({ write: [pinsPath(dir), `${JSON.stringify(pins, null, 2)}\n`] }); // under the launcher's release lock
    if (stale && saidAbout(input.said, stale).reported) {
      return { lines: lines.filter((l) => !l.startsWith(STALE_LINE)), ops };
    }
    if (stale) ops.push({ write: [stalePath(dir), saidText(input.said, stale, 'reported')] });
  }
  return { lines, ops };
}
