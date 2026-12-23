// The folders a command names and root writes into, through sudo for a limited caller: root's alone, all the way up.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { chmodSync, chownSync, lchownSync, mkdirSync, symlinkSync } from 'node:fs';
import { PrivilegesFoldersService, SUDO_LIMITED } from '#agentctl/src/features/privileges/index.ts';
import { tempDir } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

const AS_ROOT = process.getuid?.() === 0;
const OTHER = 65534; // nobody: any uid that is not root

let tmp: string;
let done: () => void;

beforeEach(() => {
  [tmp, done] = tempDir();
  process.env[SUDO_LIMITED] = '1';
});

afterEach(() => {
  delete process.env[SUDO_LIMITED];
  done();
});

// the message when refused, '' when let through
async function verdict(path: string, root = true): Promise<string> {
  const util = utilWith({ isRoot: Effect.succeed(root) });
  const check = PrivilegesFoldersService.make(util).requireRootOnly('the folder', path);
  const failed = await Effect.runPromise(Effect.flip(check).pipe(Effect.option));
  return failed._tag === 'Some' ? (failed.value as Error).message : '';
}

const REFUSED = 'can be changed by someone other than root';

describe('requireRootOnly', () => {
  test('a folder root owns, closed to writes by others, is let through; a folder not made yet is judged by its parent', async () => {
    expect(await verdict('/usr/local')).toBe('');
    expect(await verdict('/usr/local/not-made-yet/deeper')).toBe('');
  });

  test('a sticky folder others can write (/tmp) counts, but what is made inside it by someone else does not', async () => {
    expect(await verdict('/tmp')).toBe('');
    // the temporary folder belongs to whoever runs this: root's own is sound, another user's is not
    if (AS_ROOT) expect(await verdict(tmp)).toBe('');
    else expect(await verdict(tmp)).toContain(REFUSED);
  });

  test('a folder someone else owns is refused', async () => {
    if (AS_ROOT) chownSync(tmp, OTHER, OTHER);
    expect(await verdict(tmp)).toContain(`the folder ${tmp} ${REFUSED}`);
    expect(await verdict(`${tmp}/new`)).toContain(REFUSED); // its parent decides
  });

  test.skipIf(!AS_ROOT)('write by the group or by others refuses it, unless the folder is sticky', async () => {
    for (const mode of [0o770, 0o707, 0o777, 0o722]) {
      chmodSync(tmp, mode);
      expect(await verdict(tmp)).toContain(REFUSED);
      expect(await verdict(`${tmp}/new/leaf`)).toContain(REFUSED);
    }
    chmodSync(tmp, 0o1777);
    expect(await verdict(`${tmp}/new/leaf`)).toBe('');
    chmodSync(tmp, 0o755);
    expect(await verdict(`${tmp}/new/leaf`)).toBe('');
  });

  test.skipIf(!AS_ROOT)('a folder above it that others can change refuses it, whatever it is inside', async () => {
    mkdirSync(`${tmp}/open/sound`, { recursive: true });
    chmodSync(`${tmp}/open`, 0o777);
    expect(await verdict(`${tmp}/open/sound`)).toContain(REFUSED);
  });

  test.skipIf(!AS_ROOT)('a link is followed: it counts when root made it, and so does where it leads', async () => {
    mkdirSync(`${tmp}/shared`);
    chmodSync(`${tmp}/shared`, 0o777);
    mkdirSync(`${tmp}/mine`);
    symlinkSync(`${tmp}/shared`, `${tmp}/mine/link`);
    expect(await verdict(`${tmp}/mine/link`)).toContain(REFUSED); // root's link, to a folder others can write
    expect(await verdict(`${tmp}/mine/link/leaf`)).toContain(REFUSED);
    symlinkSync('/usr/local', `${tmp}/mine/fine`);
    expect(await verdict(`${tmp}/mine/fine`)).toBe('');
    lchownSync(`${tmp}/mine/fine`, OTHER, OTHER); // a link someone else made
    expect(await verdict(`${tmp}/mine/fine`)).toContain(REFUSED);
  });

  test('without the launcher saying so, or not as root, nothing is checked', async () => {
    if (AS_ROOT) chownSync(tmp, OTHER, OTHER);
    chmodSync(tmp, 0o777);
    expect(await verdict(tmp, false)).toBe('');
    delete process.env[SUDO_LIMITED];
    expect(await verdict(tmp)).toBe('');
    process.env[SUDO_LIMITED] = '0';
    expect(await verdict(tmp)).toBe('');
  });
});
