// This install's dependency versions taken into a release: the launcher (cli/agentctl) runs this file on the release it
// builds, before installing it, so it imports nothing but Node built-ins and the pure files of core/utils (what it takes
// and why is core/utils/overlay.ts). It is no part of agentctl's services: it runs with no packages installed.
//
//   bun overlay.ts <release tree> <overlay folder> [--record] [--before <release the install runs now>]
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { manifests, type Files } from '../src/core/utils/manifests.ts';
import {
  applying,
  parseOverlay,
  parsePins,
  pinsPath,
  stalePath,
  type ApplyOptions,
  type Op,
  type Overlay,
  type Pins,
  type Reader,
} from '../src/core/utils/overlay.ts';

const textOf = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, 'utf8') : undefined);

const reader =
  (root: string): Reader =>
  (rel) =>
    textOf(join(root, rel));

const filesOf = (root: string): Files => ({
  read: reader(root),
  list: (rel) => (existsSync(join(root, rel)) ? readdirSync(join(root, rel)) : []),
});

const put = (op: Op): void => {
  if ('copy' in op) {
    mkdirSync(dirname(op.copy[1]), { recursive: true });
    cpSync(op.copy[0], op.copy[1]);
    return;
  }
  mkdirSync(dirname(op.write[0]), { recursive: true });
  writeFileSync(op.write[0], op.write[1]);
};

// The install's pins and the overlay in `dir` written into the release tree `release`: the lines of what changed for the
// install (the stale line first when the packages were left out).
export function apply(release: string, dir: string, opts: ApplyOptions = {}): string[] {
  const overlayText = textOf(join(dir, 'overlay.json'));
  const pinsText = textOf(pinsPath(dir));
  const overlay: Overlay | null = overlayText === undefined ? null : parseOverlay(overlayText);
  const saved: Pins | null = pinsText === undefined ? null : parsePins(pinsText);
  const folder = filesOf(dir);
  const done = applying(release, dir, {
    release: filesOf(release),
    overlay,
    saved,
    before: opts.before && existsSync(opts.before) ? reader(opts.before) : null,
    names: () => manifests(folder),
    overlayFile: reader(dir),
    said: textOf(stalePath(dir)),
    record: opts.record ?? false,
  });
  for (const op of done.ops) put(op);
  return done.lines;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [release, dir] = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--before');
  if (!release || !dir) {
    process.stderr.write('usage: bun overlay.ts <release> <overlay> [--record] [--before <release>]\n');
    process.exit(2);
  }
  const at = args.indexOf('--before');
  const before = at >= 0 ? args[at + 1] : undefined;
  const opts: ApplyOptions = { record: args.includes('--record'), ...(before ? { before } : {}) };
  for (const l of apply(release, dir, opts)) process.stderr.write(`agentctl: ${l}\n`);
}
