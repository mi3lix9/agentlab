// The release folder's web app and marker: built once per change of what it is built from, else the last one's.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { Program } from '#agentctl/src/features/updates/utils/agentreload.ts';
import { Treehash } from '#agentctl/src/core/treehash.ts';
import { Effect } from 'effect';
import { Failed } from '#agentctl/src/core/util.ts';
import {
  release as layout,
  StacksCommandsService,
  StacksLayoutService,
  StacksReleaseService,
} from '#agentctl/src/features/stacks/index.ts';
import { tempDir } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { updatesWith } from '#tests/agentctl/support/update-parts.ts';

let dir = '';
let done: () => void = () => undefined;

const util = utilWith();
const treehash = Treehash.make();
const layoutService = StacksLayoutService.make(util);
const mounted = (root: string): boolean => Effect.runSync(layoutService.mounted(root));
const agentsMounted = (root: string): boolean => Effect.runSync(layoutService.agentsMounted(root));
const commandsService = StacksCommandsService.make(util, treehash);
const releaseService = StacksReleaseService.make(util, treehash, commandsService);
const commands = {
  commandNames: (root: string) => Effect.runSync(commandsService.commandNames(root)),
  commandKeys: (root: string) => Effect.runSync(commandsService.commandKeys(root)),
  build: (root: string, previous: string | null, bun: string) =>
    Effect.runSync(commandsService.build(root, previous, bun)),
};
const release = {
  webKey: (root: string) => Effect.runSync(releaseService.webKey(root)),
  precompress: (dist: string): void => {
    Effect.runSync(releaseService.precompress(dist));
  },
  finish: (root: string, previous: string | null, bun?: string) =>
    Effect.runSync(releaseService.finish(root, previous, bun)),
};

const reloading = updatesWith({ layout: layoutService }).agentreload;
const agentreload = {
  programKey: (dir: string, program: Program): string => Effect.runSync(reloading.programKey(dir, program)),
};

const TOOLS = 'apps/backend/src/agent-tools';
const BUILDER = 'scripts/build-agent-tools.ts';
const COMMANDS = 'apps/backend/src/entry/agent-tools';
const HUB = 'apps/backend/src/entry/hub.ts';
const BACKEND_MANIFEST = 'apps/backend/package.json';

// A folder of a small workspace: the web app, the packages it is built from, and the backend with the agent commands
// and the hub's entry.
function tree(name: string, edits: Record<string, string> = {}): string {
  const files: Record<string, string> = {
    'package.json': '{"workspaces":["apps/*","packages/*"]}',
    'bun.lock': 'lock',
    'bunfig.toml': '',
    'apps/web/package.json': '{"name":"@agentlab/web"}',
    [BACKEND_MANIFEST]: '{"name":"@agentlab/backend","dependencies":{"@agentlab/core":"workspace:*"}}',
    [`${COMMANDS}/agent-worker.ts`]: 'import "../../agent-tools/worker.ts";\nimport "@agentlab/core/src/index.ts";',
    [`${TOOLS}/worker.ts`]: 'export const w = 1;',
    [`${COMMANDS}/watch.ts`]: 'import "../../agent-tools/helper.ts";',
    [`${TOOLS}/helper.ts`]: 'export const h = 1;',
    [`${COMMANDS}/helper.test.ts`]: 'a test is no command',
    'apps/web/src/main.tsx': 'web',
    [HUB]: 'hub();',
    'packages/core/package.json': '{"name":"@agentlab/core"}',
    'packages/core/src/index.ts': 'export const core = 1;',
    'packages/ui/package.json': '{"name":"@agentlab/ui"}',
    'packages/ui/src/index.ts': 'ui',
    ...edits,
  };
  const root = join(dir, name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

// A stand-in for bun: `install` does nothing, `--bun vite build` writes a bundle with one script over 1 KB.
function fakeBun(fails = false, commandsFail = false): string {
  const path = join(dir, `bun-${fails ? 'fails' : 'fake'}${commandsFail ? '-commands' : ''}`);
  const build = fails
    ? 'echo "vite: boom" >&2; exit 1'
    : 'mkdir -p dist && echo page > dist/index.html && head -c 3000 /dev/zero | tr "\\0" a > dist/app.js && echo x > dist/small.js';
  const commands = commandsFail
    ? 'echo "bundle: boom" >&2; exit 1'
    : 'out="$2"; shift 2; mkdir -p "$out"; for c in "$@"; do echo "command $c" > "$out/$c"; echo map > "$out/$c.map"; done';
  writeFileSync(path, `#!/bin/sh\ncase "$1" in\n  --bun) ${build} ;;\n  ${BUILDER}) ${commands} ;;\nesac\nexit 0\n`, {
    mode: 0o755,
  });
  return path;
}

beforeEach(() => {
  [dir, done] = tempDir();
});

afterEach(() => {
  done();
});

describe('the key of the web app', () => {
  test('it moves with the web sources, the lock and a manifest, and not with the hub', () => {
    const a = release.webKey(tree('a'));
    expect(release.webKey(tree('hub', { [HUB]: 'hub(2);' }))).toBe(a);
    expect(release.webKey(tree('web', { 'apps/web/src/main.tsx': 'web 2' }))).not.toBe(a);
    expect(release.webKey(tree('ui', { 'packages/ui/src/index.ts': 'ui 2' }))).not.toBe(a);
    expect(release.webKey(tree('lock', { 'bun.lock': 'lock 2' }))).not.toBe(a);
    expect(release.webKey(tree('manifest', { [BACKEND_MANIFEST]: '{"name":"@agentlab/backend","x":1}' }))).not.toBe(a);
  });
});

describe('precompress', () => {
  test('a script, style or icon over 1 KB is gzipped beside itself, the rest is left alone', () => {
    const dist = join(dir, 'dist');
    mkdirSync(join(dist, 'assets'), { recursive: true });
    writeFileSync(join(dist, 'assets', 'big.js'), 'a'.repeat(3000));
    writeFileSync(join(dist, 'assets', 'small.js'), 'a');
    writeFileSync(join(dist, 'big.png'), 'a'.repeat(3000));
    release.precompress(dist);
    expect(gunzipSync(readFileSync(join(dist, 'assets', 'big.js.gz'))).toString()).toBe('a'.repeat(3000));
    expect(
      readdirSync(dist, { recursive: true })
        .map(String)
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(['assets', 'assets/big.js', 'assets/big.js.gz', 'assets/small.js', 'big.png']);
  });
});

describe('the web app of a release', () => {
  test('it is built once, and the marker says containers may mount the release', () => {
    const root = tree('r1');
    expect(release.finish(root, null, fakeBun())).toBe('web app built, 2 agent commands (2 built, 0 reused)');
    expect(readFileSync(join(root, layout.STATIC, 'index.html'), 'utf8')).toBe('page\n');
    expect(existsSync(join(root, layout.STATIC, 'app.js.gz'))).toBe(true);
    expect(existsSync(join(root, layout.STATIC, 'small.js.gz'))).toBe(false);
    expect(Effect.runSync(layoutService.mounted(root))).toBe(true);
    expect(Effect.runSync(layoutService.agentsMounted(root))).toBe(true);
    expect(readFileSync(join(root, layout.BIN, 'agent-worker'), 'utf8')).toBe('command agent-worker\n');
    expect(existsSync(`${root}.web`)).toBe(false); // the scratch folder is gone
  });

  test('a release whose web inputs did not change takes the last one, built or not', () => {
    const first = tree('r1');
    release.finish(first, null, fakeBun());
    const second = tree('r2', { [HUB]: 'hub(2);' });
    expect(release.finish(second, first, fakeBun(true))).toBe('web app reused, 2 agent commands (0 built, 2 reused)'); // a bun that fails never builds the web app
    expect(readFileSync(join(second, layout.STATIC, 'index.html'), 'utf8')).toBe('page\n');
    expect(release.webKey(second)).toBe(readFileSync(join(second, layout.WEB_KEY), 'utf8').trim());
  });

  test("the agent commands are the last release's when nothing they are bundled from changed", () => {
    const first = tree('r1');
    release.finish(first, null, fakeBun());
    // the hub changes, which no command imports: a bun that fails never bundles anything
    const second = tree('r2', { [HUB]: 'hub(2);' });
    expect(release.finish(second, first, fakeBun(true, true))).toBe(
      'web app reused, 2 agent commands (0 built, 2 reused)',
    );
    expect(readFileSync(join(second, layout.BIN, 'agent-worker'), 'utf8')).toBe('command agent-worker\n');
    expect(existsSync(join(second, layout.BIN, 'agent-worker.map'))).toBe(true);
    expect(JSON.parse(readFileSync(join(second, layout.COMMANDS_KEY), 'utf8'))).toEqual(commands.commandKeys(second));
  });

  test('only the commands whose inputs changed are bundled again, and the rest keep the last release’s', () => {
    const first = tree('r1');
    expect(release.finish(first, null, fakeBun())).toBe('web app built, 2 agent commands (2 built, 0 reused)');
    expect(commands.commandNames(first)).toEqual(['agent-worker', 'watch']); // a test beside them is no command
    // a file only agent-worker imports
    const worker = tree('worker', { [`${TOOLS}/worker.ts`]: 'console.log("w2");' });
    expect(release.finish(worker, first, fakeBun())).toBe('web app reused, 2 agent commands (1 built, 1 reused)');
    expect(readFileSync(join(worker, layout.BIN, 'watch'), 'utf8')).toBe('command watch\n');
    // a file only watch imports
    const helper = tree('helper', { [`${TOOLS}/helper.ts`]: 'export const h = 2;' });
    expect(release.finish(helper, first, fakeBun())).toBe('web app reused, 2 agent commands (1 built, 1 reused)');
    // a package only agent-worker imports
    const core = tree('core', { 'packages/core/src/index.ts': 'export const core = 2;' });
    expect(release.finish(core, first, fakeBun())).toBe('web app built, 2 agent commands (1 built, 1 reused)');
  });

  test('every command is bundled again when the lock, Bun or a manifest moved, or the last release has none', () => {
    const first = tree('r1');
    release.finish(first, null, fakeBun());
    const keys = commands.commandKeys(first);
    for (const [name, edits] of [
      ['lock', { 'bun.lock': 'lock 2' }],
      ['bun', { '.bun-version': '1.9.9\n' }],
      ['manifest', { 'packages/ui/package.json': '{"name":"@agentlab/ui","x":1}' }],
    ] as const) {
      const other = commands.commandKeys(tree(name, edits));
      expect(other['agent-worker']).not.toBe(keys['agent-worker']);
      expect(other['watch']).not.toBe(keys['watch']);
    }
    expect(commands.commandKeys(tree('hub', { [HUB]: 'hub(2);' }))).toEqual(keys);
    // a previous release that has no commands, or kept them under the old single key, builds them all
    expect(release.finish(tree('r3'), tree('none'), fakeBun())).toBe(
      'web app built, 2 agent commands (2 built, 0 reused)',
    );
    writeFileSync(join(first, layout.COMMANDS_KEY), 'abc123\n');
    expect(release.finish(tree('r4'), first, fakeBun())).toBe('web app reused, 2 agent commands (2 built, 0 reused)');
  });

  test('a command the build did not make is a failure, not a release without it', () => {
    const bun = join(dir, 'bun-lazy');
    writeFileSync(bun, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(() => commands.build(tree('r1'), null, bun)).toThrow(Failed);
  });

  test('a release whose web inputs changed builds again', () => {
    const first = tree('r1');
    release.finish(first, null, fakeBun());
    const second = tree('r2', { 'apps/web/src/main.tsx': 'web 2' });
    expect(release.finish(second, first, fakeBun())).toBe('web app built, 2 agent commands (0 built, 2 reused)'); // the web app is no part of them
  });

  test('a build that fails leaves no marker, no bundle and no scratch folder', () => {
    const root = tree('r1');
    expect(() => release.finish(root, null, fakeBun(true))).toThrow(Failed);
    expect(Effect.runSync(layoutService.mounted(root))).toBe(false);
    expect(existsSync(join(root, layout.STATIC))).toBe(false);
    expect(existsSync(`${root}.web`)).toBe(false);
  });

  test('a folder that is not a release is refused', () => {
    expect(() => release.finish(join(dir, 'nothing'), null, fakeBun())).toThrow('is not a release folder');
  });

  test('a release without the marker, or with another layout, is not mounted', () => {
    const root = tree('r1');
    expect(Effect.runSync(layoutService.mounted(root))).toBe(false);
    writeFileSync(join(root, layout.LAYOUT_FILE), '1\n');
    expect(Effect.runSync(layoutService.mounted(root))).toBe(false);
    // layout 2 holds the services' code and the web app, 3 also the agents' commands
    writeFileSync(join(root, layout.LAYOUT_FILE), '2\n');
    expect([mounted(root), agentsMounted(root)]).toEqual([true, false]);
    writeFileSync(join(root, layout.LAYOUT_FILE), `${layout.LAYOUT}\n`);
    expect([mounted(root), agentsMounted(root)]).toEqual([true, true]);
  });
});

describe('the agent commands bundled by the real Bun, release after release', () => {
  // the commands as the agent's programs run them: a real bundle each, from the real build script
  const real = (name: string, edits: Record<string, string> = {}): string =>
    tree(name, {
      [BUILDER]: readFileSync(join(import.meta.dir, '../../../..', BUILDER), 'utf8'),
      [`${COMMANDS}/agent-worker.ts`]: 'import "../../agent-tools/worker.ts";\nconsole.log("worker");',
      [`${COMMANDS}/watch.ts`]: 'import "../../agent-tools/helper.ts";\nconsole.log("watch");',
      [`${TOOLS}/worker.ts`]: 'console.log("w1");',
      [`${TOOLS}/helper.ts`]: 'console.log("h1");',
      ...edits,
    });
  const worker = { name: 'agent-worker', bin: 'agent-worker' };
  const watch = { name: 'watch', bin: 'watch' };

  test('a release where one command changed builds that one, and the others run on as before', () => {
    const first = real('r1');
    expect(commands.build(first, null, process.execPath)).toMatchObject({ built: 2, reused: 0 });
    const second = real('r2', { [`${TOOLS}/worker.ts`]: 'console.log("w2");' });
    expect(commands.build(second, first, process.execPath)).toMatchObject({ count: 2, built: 1, reused: 1 });
    const bin = (root: string, name: string): string => readFileSync(join(root, layout.BIN, name), 'utf8');
    expect(bin(second, 'watch')).toBe(bin(first, 'watch'));
    expect(bin(second, 'agent-worker')).not.toBe(bin(first, 'agent-worker'));
    // so the agent restarts the one program that changed
    expect(agentreload.programKey(second, watch)).toBe(agentreload.programKey(first, watch));
    expect(agentreload.programKey(second, worker)).not.toBe(agentreload.programKey(first, worker));
  });

  test('a program is not restarted for a bundle built again from the same files in another release', () => {
    const first = real('r1');
    commands.build(first, null, process.execPath);
    const again = real('r2'); // no previous release to take bundles from: all are built here, under another path
    expect(commands.build(again, null, process.execPath)).toMatchObject({ built: 2, reused: 0 });
    for (const program of [worker, watch]) {
      expect(agentreload.programKey(again, program)).toBe(agentreload.programKey(first, program));
    }
    // a bundle holds the path it was built under (agent-worker's has its node_modules'): other bytes, same files
    writeFileSync(join(again, layout.BIN, 'watch'), 'a bundle with another path in it');
    expect(agentreload.programKey(again, watch)).toBe(agentreload.programKey(first, watch));
    // a release that records no keys (an older one) is told apart by its bundle's bytes, as before
    rmSync(join(again, layout.COMMANDS_KEY));
    expect(agentreload.programKey(again, watch)).not.toBe(agentreload.programKey(first, watch));
  });
});
