// Root's file access inside an agent's folders: made where missing, never through a link or a file.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { Util } from '#agentctl/src/core/util.ts';
import { AgentsFolderService } from '#agentctl/src/features/agents/folder.service.ts';
import { NotAFolder } from '#agentctl/src/features/agents/utils/agentfolder.ts';
import { quiet, tempDir } from '#tests/agentctl/support/helpers.ts';

const [tmp, cleanup] = tempDir();
afterAll(cleanup);

let n = 0;
let base: string;
const uid = process.getuid?.() ?? 0; // new folders and files belong to whoever runs the test
const folders = AgentsFolderService.make(Util.make());

beforeEach(() => {
  base = `${tmp}/home-${++n}`;
  mkdirSync(base);
  quiet();
});

afterEach(quiet);

describe('Opening a folder', () => {
  test('makes each missing part when asked, and reads and writes files inside it', () => {
    const out = Effect.runSync(
      folders.within(base, 'a/b', true, (f) =>
        Effect.gen(function* using() {
          yield* f.write('x.json', '{"k":1}', uid);
          yield* f.write('y.txt', 'text', uid, 0o600);
          return {
            json: yield* f.readJson('x.json'),
            text: yield* f.read('y.txt'),
            missing: yield* f.read('nope'),
            names: yield* f.names('.json'),
            file: yield* f.isFile('y.txt'),
            exists: yield* f.exists('x.json'),
          };
        }),
      ),
    );
    expect(out).toEqual({ json: { k: 1 }, text: 'text', missing: null, names: ['x.json'], file: true, exists: true });
  });

  test('a missing folder without create fails as the file system does', () => {
    expect(() => Effect.runSync(folders.open(base, 'a/b'))).toThrow(/ENOENT/);
  });

  test('a part that climbs is refused', () => {
    expect(() => Effect.runSync(folders.open(base, 'a/../b', true, uid))).toThrow(/bad path part '\.\.'/);
  });

  test('removes a file, and a file that is gone is no matter', () => {
    Effect.runSync(
      folders.within(base, '', false, (f) =>
        Effect.gen(function* using() {
          yield* f.write('gone', 'x', uid);
          yield* f.remove('gone');
          yield* f.remove('gone');
          expect(yield* f.exists('gone')).toBe(false);
        }),
      ),
    );
  });

  test('a name with a path in it is refused', () => {
    expect(() => {
      Effect.runSync(folders.within(base, '', false, (f) => f.write('../x', 'y', uid)));
    }).toThrow(/bad file name/);
  });
});

describe('A link or a file where a folder belongs', () => {
  test('a symlink is NotAFolder, naming it', () => {
    mkdirSync(`${tmp}/elsewhere`, { recursive: true });
    symlinkSync(`${tmp}/elsewhere`, `${base}/link`);
    const error = Effect.runSync(Effect.flip(folders.dir(base, 'link/inside', true, uid)));
    expect(error).toBeInstanceOf(NotAFolder);
    expect(error.message).toContain(`${base}/link is a symlink`);
  });

  test('a file is NotAFolder too, and refused warns and goes on', () => {
    writeFileSync(`${base}/file`, 'x');
    const attempt = Effect.flatMap(folders.dir(base, 'file/inside', true, uid), () => Effect.succeed('made'));
    expect(Effect.runSync(Effect.flip(attempt)).message).toContain('a file, not a folder');
    expect(Effect.runSync(folders.refused(attempt))).toBeUndefined();
  });

  test('another error is not NotAFolder', () => {
    const error = new Error('boom');
    expect(Effect.runSync(folders.notAFolder(base, 'x', error))).toBe(error);
  });
});
