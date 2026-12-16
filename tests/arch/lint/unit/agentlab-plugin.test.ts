import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const REPO = join(import.meta.dir, '..', '..', '..', '..');
const OXLINT = join(REPO, 'node_modules', '.bin', 'oxlint');
const RULES = ['zones', 'file-roles', 'no-loose-helpers', 'no-raw-style'];

let root = '';

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// A workspace of the given files, linted with only the plugin's rules: each problem as `<file>: <message>`.
function lint(files: Record<string, string>): string[] {
  root = mkdtempSync(join(tmpdir(), 'agentlab-lint-'));
  const manifest = (name: string) => JSON.stringify({ name });
  const tree: Record<string, string> = {
    'package.json': JSON.stringify({
      workspaces: ['packages/*', 'apps/*'],
      imports: { '#gate/*': './apps/gate/*' },
    }),
    'packages/core/package.json': manifest('@agentlab/core'),
    'packages/ui/package.json': manifest('@agentlab/ui'),
    'packages/t3/package.json': manifest('@agentlab/t3'),
    'packages/platform/package.json': manifest('@agentlab/platform'),
    'apps/backend/package.json': manifest('@agentlab/backend'),
    'apps/hub/package.json': manifest('@agentlab/hub'),
    'apps/gate/package.json': manifest('@agentlab/gate'),
    'apps/web/package.json': manifest('@agentlab/web'),
    '.oxlintrc.json': JSON.stringify({
      jsPlugins: [{ name: 'agentlab', specifier: join(REPO, 'scripts', 'lint', 'agentlab-plugin.ts') }],
      rules: Object.fromEntries(RULES.map((r) => [`agentlab/${r}`, 'error'])),
    }),
    ...files,
  };
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const run = Bun.spawnSync(
    ['bun', OXLINT, '-A', 'all', ...RULES.flatMap((r) => ['-D', `agentlab/${r}`]), '-f', 'unix', '.'],
    {
      cwd: root,
    },
  );
  return run.stdout
    .toString()
    .split('\n')
    .map((line) => /^(.+?):\d+:\d+: (.+) \[Error\/agentlab\([\w-]+\)\]$/.exec(line))
    .filter((m) => m !== null)
    .map((m) => `${m[1]}: ${m[2]}`)
    .sort((a, b) => a.localeCompare(b));
}

test('a package imports only packages; an app never imports another app, nor reaches outside its folder', () => {
  expect(
    lint({
      'packages/platform/src/a.ts':
        "import '@agentlab/hub/x';\nimport '../../core/src/b.ts';\nimport '@agentlab/core';\n",
      'packages/core/src/b.ts': 'export {};\n',
      'apps/hub/src/main.ts':
        "import '@agentlab/gate/src/x';\nimport '../../gate/src/x.ts';\nimport '#gate/src/x.ts';\nimport '../../../scripts/y.ts';\nimport '@agentlab/platform';\n",
      'apps/gate/src/x.ts': 'export {};\n',
      'scripts/y.ts': 'export {};\n',
    }),
  ).toEqual([
    'apps/hub/src/main.ts: ../../../scripts/y.ts reaches outside apps/hub; import its package',
    'apps/hub/src/main.ts: imports ../../gate/src/x.ts; an app never imports another app',
    'apps/hub/src/main.ts: imports @agentlab/gate/src/x; an app never imports another app',
    "apps/hub/src/main.ts: imports #gate/src/x.ts; only tests reach an app through the root's #<app>/* imports",
    'packages/platform/src/a.ts: ../../core/src/b.ts reaches outside packages/platform; import its package',
    'packages/platform/src/a.ts: imports @agentlab/hub/x; a package never imports an app',
  ]);
});

test('a backend target other than accounts never reaches T3, and the web app imports only ui and core', () => {
  expect(
    lint({
      'apps/backend/src/accounts/a.ts': "import '@agentlab/t3/db';\n",
      'apps/backend/src/features/runs/accounts/utils/a.ts': "import '@agentlab/t3/db';\n",
      'apps/backend/src/hub/a.ts': "import type { X } from '@agentlab/t3';\nexport type { X };\n",
      'apps/backend/src/features/runs/hub/utils/a.ts': "import '@agentlab/t3';\n",
      'apps/backend/src/entry/gate.ts': "import '@agentlab/t3';\n",
      // what no target owns is checked over what each entry reaches (scripts/boundaries.ts)
      'apps/backend/src/features/runs/utils/a.ts': "import '@agentlab/t3';\n",
      'apps/web/src/app/a.ts':
        "import '@agentlab/ui';\nimport '@agentlab/core/hub';\nimport '@agentlab/platform/runs';\n",
    }),
  ).toEqual([
    'apps/backend/src/entry/gate.ts: imports @agentlab/t3; only accounts reaches T3',
    'apps/backend/src/features/runs/hub/utils/a.ts: imports @agentlab/t3; only accounts reaches T3',
    'apps/backend/src/hub/a.ts: imports @agentlab/t3; only accounts reaches T3',
    'apps/web/src/app/a.ts: imports @agentlab/platform/runs; the web app imports only @agentlab/ui and @agentlab/core',
  ]);
});

test("a backend target's folders are its own: no other target's code, and a feature's index per target", () => {
  expect(
    lint({
      'apps/backend/src/hub/a.ts':
        "import '../docket/b.ts';\nimport '../features/runs/hub/index.ts';\nimport '../features/runs/docket/index.ts';\nimport '../features/runs/index.ts';\n",
      'apps/backend/src/docket/b.ts': 'export {};\n',
      'apps/backend/src/features/runs/index.ts': 'export {};\n',
      'apps/backend/src/features/runs/hub/index.ts': 'export {};\n',
      'apps/backend/src/features/runs/hub/service.ts': 'export {};\n',
      'apps/backend/src/features/runs/hub/utils/c.ts': 'export {};\n',
      'apps/backend/src/features/runs/docket/index.ts': 'export {};\n',
      'apps/backend/src/features/runs/docket/helpers.ts': 'export {};\n',
      'apps/backend/src/features/alerts/service.ts':
        "import '../runs/hub/index.ts';\nimport '../runs/hub/utils/c.ts';\nimport '../runs/hub/service.ts';\n",
    }),
  ).toEqual([
    'apps/backend/src/features/alerts/service.ts: imports apps/backend/src/features/runs/hub/service.ts; another feature is reached only through its index.ts',
    "apps/backend/src/features/alerts/service.ts: imports apps/backend/src/features/runs/hub/utils/c.ts; a feature's utils stay inside that feature",
    'apps/backend/src/features/runs/docket/helpers.ts: helpers.ts is no role; name it <role>.ts or <qualifier>.<role>.ts, or put it in utils/',
    "apps/backend/src/hub/a.ts: imports apps/backend/src/docket/b.ts; a deploy target never imports another target's code",
    "apps/backend/src/hub/a.ts: imports apps/backend/src/features/runs/docket/index.ts; a deploy target never imports another target's code",
  ]);
});

test("features meet through their index, a feature's utils stay inside it, shared sits below them", () => {
  expect(
    lint({
      'apps/web/src/features/docket/index.ts': "export { useBoard } from './hooks/board';\n",
      'apps/web/src/features/docket/hooks/board.ts':
        "import { say } from '@agentlab/ui';\nexport const useBoard = say;\n",
      'apps/web/src/features/docket/utils/x.ts': 'export const x = 1;\n',
      'apps/web/src/features/inbox/screens/Inbox.tsx':
        "import { useBoard } from '../../docket';\nimport { useBoard as b } from '../../docket/hooks/board';\nimport { x } from '../../docket/utils/x';\nexport { useBoard, b, x };\n",
      'apps/web/src/features/inbox/screens/Shell.tsx':
        "import { Shell } from '../../../app/Shell';\nexport { Shell };\n",
      'apps/web/src/shared/utils/y.ts': "import { useBoard } from '../../features/docket';\nexport { useBoard };\n",
      'apps/web/src/app/Shell.tsx':
        "import { useBoard } from '../features/docket';\nconst Inbox = () => import('../features/inbox/screens/Inbox');\nexport const Shell = 1;\nexport { useBoard, Inbox };\n",
      'apps/hub/src/features/runs/service.ts': "import { a } from '../alerts/repository.ts';\nexport { a };\n",
      'apps/hub/src/features/alerts/repository.ts': 'export const a = 1;\n',
    }),
  ).toEqual([
    'apps/hub/src/features/runs/service.ts: imports apps/hub/src/features/alerts/repository.ts; another feature is reached only through its index.ts',
    'apps/web/src/features/inbox/screens/Inbox.tsx: imports apps/web/src/features/docket/hooks/board.ts; another feature is reached only through its index.ts',
    "apps/web/src/features/inbox/screens/Inbox.tsx: imports apps/web/src/features/docket/utils/x.ts; a feature's utils stay inside that feature",
    'apps/web/src/features/inbox/screens/Shell.tsx: imports apps/web/src/app/Shell.tsx; a feature never imports the app',
    'apps/web/src/shared/utils/y.ts: imports apps/web/src/features/docket/index.ts; shared code sits below the features and the app',
  ]);
});

test("a CLI's main.ts and commands reach another feature's command.ts", () => {
  expect(
    lint({
      'apps/agentctl/src/features/apply/command.ts': 'export const apply = 1;\n',
      'apps/agentctl/src/features/apply/utils/x.ts': 'export const x = 1;\n',
      'apps/agentctl/src/features/doctor/command.ts':
        "import { apply } from '@/features/apply/command.ts';\nexport { apply };\n",
      'apps/agentctl/src/features/doctor/utils/y.ts':
        "import { apply } from '@/features/apply/command.ts';\nexport { apply };\n",
      'apps/agentctl/src/main.ts': "import { apply } from './features/apply/command.ts';\nexport { apply };\n",
      'apps/local/src/features/status/command.ts': 'export const status = 1;\n',
      'apps/local/src/main.ts': "import { status } from './features/status/command.ts';\nexport { status };\n",
    }),
  ).toEqual([
    'apps/agentctl/src/features/doctor/utils/y.ts: imports apps/agentctl/src/features/apply/command.ts; another feature is reached only through its index.ts',
  ]);
});

test("a test reaches only its own app's tests and tests/support", () => {
  expect(
    lint({
      'tests/hub/push/unit/a.test.ts':
        "import '../../support/fake.ts';\nimport '../../../support/guard.ts';\nimport '../../../gate/support/x.ts';\n",
      'tests/hub/support/fake.ts': 'export {};\n',
      'tests/support/guard.ts': 'export {};\n',
      'tests/gate/support/x.ts': 'export {};\n',
    }),
  ).toEqual([
    "tests/hub/push/unit/a.test.ts: imports ../../../gate/support/x.ts; a test reaches only its own app's tests and tests/support",
  ]);
});

test("a feature's files are its roles; role files keep helpers to one expression", () => {
  expect(
    lint({
      'apps/hub/src/features/runs/index.ts': 'export {};\n',
      'apps/hub/src/features/runs/service.ts':
        'export const short = (x: number) => x + 1;\nfunction one(x: number) {\n  return x;\n}\nfunction long(x: number) {\n  const y = x + 1;\n  return y;\n}\nexport class RunsService {\n  go() {\n    const a = 1;\n    return one(a) + long(a);\n  }\n}\n',
      'apps/hub/src/features/runs/turn.machine.ts': 'export {};\n',
      'apps/hub/src/features/runs/utils/clip.ts': 'export {};\n',
      'apps/hub/src/features/runs/helpers.ts': 'export {};\n',
      'apps/hub/src/features/runs/things/a.ts': 'export {};\n',
      'apps/local/src/features/status/command.ts':
        'const one = (x: number) => x + 1;\nconst long = (x: number) => {\n  const y = x + 1;\n  return y;\n};\nexport class StatusCommand {\n  go() {\n    return long(one(1));\n  }\n}\n',
      'apps/local/src/features/status/utils/command.ts':
        'export const long = (x: number) => {\n  const y = x + 1;\n  return y;\n};\n',
      'apps/web/src/features/docket/screens/Board.tsx': 'export {};\n',
      'apps/web/src/features/docket/Board.tsx': 'export {};\n',
    }),
  ).toEqual([
    'apps/hub/src/features/runs/helpers.ts: helpers.ts is no role; name it <role>.ts or <qualifier>.<role>.ts, or put it in utils/',
    "apps/hub/src/features/runs/service.ts: a helper longer than one expression; move it to the feature's utils/",
    "apps/hub/src/features/runs/things/a.ts: things/ is not a feature's folder; use utils, migrations",
    "apps/local/src/features/status/command.ts: a helper longer than one expression; move it to the feature's utils/",
    'apps/web/src/features/docket/Board.tsx: Board.tsx sits loose in the feature; put it in screens, hooks, api, state, utils, components',
  ]);
});

test('the web app has no inline style, written class name or raw colour', () => {
  expect(
    lint({
      'apps/web/src/features/docket/screens/Board.tsx':
        "export const A = (p: { c?: string }) => <div style={{ color: 'red' }} className=\"x\">{p.c}</div>;\nexport const B = (p: { c?: string }) => <List className={p.c} />;\nconst List = (_: { className?: string }) => null;\nexport const tint = '#ff0000';\n",
    }),
  ).toEqual([
    'apps/web/src/features/docket/screens/Board.tsx: a class name; style through @agentlab/ui',
    "apps/web/src/features/docket/screens/Board.tsx: a raw colour #ff0000; colours are @agentlab/ui's theme roles",
    'apps/web/src/features/docket/screens/Board.tsx: an inline style; style through @agentlab/ui',
  ]);
});

test('a known break is not reported, and a fixed one says to take it off the list', () => {
  expect(
    lint({
      'scripts/lint/known-breaks.json': JSON.stringify({
        'agentlab/zones': ['apps/hub/src/a.ts', 'apps/hub/src/b.ts'],
      }),
      'apps/hub/src/a.ts': "import '../../gate/src/x.ts';\n",
      'apps/hub/src/b.ts': "import '@agentlab/core';\n",
      'apps/gate/src/x.ts': 'export {};\n',
    }),
  ).toEqual([
    'apps/hub/src/b.ts: apps/hub/src/b.ts no longer breaks agentlab/zones; take it off scripts/lint/known-breaks.json',
  ]);
});
