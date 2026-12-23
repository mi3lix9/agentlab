// Backups encrypted with age, in a test: an obviously fake recipient, the fake `age` program (fake-age.ts) on PATH, and
// the identity file that opens what was encrypted to a recipient.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// valid in form (age1 and 58 bech32 characters), a key nobody holds
export const RECIPIENT = `age1${'x'.repeat(58)}`;
export const OTHER_RECIPIENT = `age1${'y'.repeat(58)}`;

// The file's first line as the fake age writes it: the recipient the set was encrypted to.
export const headerOf = (file: Buffer): string => file.subarray(0, file.indexOf('\n')).toString();

// An `age` first on PATH (until the test file ends: the harness puts the environment back); `dir` is the test's own.
export function fakeAge(dir: string): void {
  const bin = join(dir, 'fake-bin');
  mkdirSync(bin, { recursive: true });
  const wrapper = join(bin, 'age');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, 'fake-age.ts')}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  process.env['PATH'] = `${bin}:${process.env['PATH'] ?? ''}`;
}

// The identity file that opens a set encrypted to `recipient`.
export function identityFor(dir: string, recipient: string = RECIPIENT): string {
  const path = join(dir, `identity-${recipient.slice(-3)}.txt`);
  writeFileSync(path, `fake-identity-for ${recipient}\n`, { mode: 0o600 });
  return path;
}
