import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { check } from '#scripts/boundaries.ts';

let root = '';

// the workspace's folders of members, as the root package.json lists them
const ROOT_MANIFEST = JSON.stringify({ workspaces: ['packages/*', 'packages/kernel/*', 'apps/*'] });

function tree(files: Record<string, string>): string {
  root = mkdtempSync(join(tmpdir(), 'boundaries-'));
  for (const [path, text] of Object.entries({ 'package.json': ROOT_MANIFEST, ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const manifest = (name: string, deps: string[] = []): string =>
  JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((d) => [d, 'workspace:*'])) });

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test('a clean workspace has no problems', () => {
  const r = tree({
    'packages/log/package.json': manifest('@agentlab/log'),
    'packages/log/src/index.ts': 'export const x = 1;\n',
    'apps/hub/package.json': manifest('@agentlab/hub', ['@agentlab/log']),
    'apps/hub/src/main.ts': "import { x } from '@agentlab/log';\nimport { y } from './y.ts';\nexport { x, y };\n",
    'apps/hub/src/y.ts': 'export const y = 2;\n',
  });
  expect(check(r)).toEqual([]);
});

test("a kernel package is a member: what it imports and who imports it are checked like any package's", () => {
  const r = tree({
    'packages/kernel/changes/package.json': manifest('@agentlab/changes'),
    'packages/kernel/changes/src/index.ts': "import { x } from '@agentlab/log';\nexport { x };\n",
    'packages/log/package.json': manifest('@agentlab/log'),
    'packages/log/src/index.ts': 'export const x = 1;\n',
  });
  expect(check(r)).toEqual([
    'packages/kernel/changes/src/index.ts: imports @agentlab/log, which packages/kernel/changes does not list',
  ]);
});

test('layering, listing, cycles, one-place code and secrets in jobs', () => {
  const r = tree({
    'packages/a/package.json': manifest('@agentlab/a', ['@agentlab/b', '@agentlab/hub']),
    'packages/a/src/index.ts':
      "import { createHmac } from 'node:crypto';\nexport const mac = createHmac('sha256', 'k');\n",
    'packages/b/package.json': manifest('@agentlab/b', ['@agentlab/a']),
    'packages/b/src/index.ts': 'export {};\n',
    'apps/hub/package.json': manifest('@agentlab/hub', ['@agentlab/gate']),
    'apps/hub/src/main.ts': "import '@agentlab/a';\n",
    'apps/gate/package.json': manifest('@agentlab/gate'),
    'apps/gate/src/main.ts': "defineJob({ schema: z.object({ token: z.string() }) });\nnew Worker('q');\n",
  });
  const problems = check(r).join('\n');
  expect(problems).toContain('package cycle: @agentlab/a -> @agentlab/b -> @agentlab/a');
  expect(problems).toContain('packages/a: a package depends on app @agentlab/hub');
  expect(problems).toContain('apps/hub: an app depends on app @agentlab/gate');
  expect(problems).toContain('apps/hub/src/main.ts: imports @agentlab/a, which apps/hub does not list');
  expect(problems).toContain('packages/a/src/index.ts: \\bcreateHmac\\( belongs only in packages/platform/src/auth/**');
  expect(problems).toContain('apps/gate/src/main.ts: a job schema names a secret field');
  expect(problems).toContain('apps/gate/src/main.ts: \\bnew (Queue|Worker|FlowProducer|QueueEvents)\\(');
});

test("T3's CLI, RPC, runtime file and database are reached through @agentlab/t3 alone", () => {
  const r = tree({
    'packages/t3/package.json': manifest('@agentlab/t3'),
    'packages/t3/src/db/index.ts': 'export {};\n',
    'apps/companion/package.json': manifest('@agentlab/companion', ['@agentlab/t3']),
    'apps/companion/src/a.ts':
      "import { readT3, Run } from '@agentlab/t3/db';\nexec(['t3', 'thread', 'start']);\nread('server-runtime.json');\n",
    'apps/companion/src/b.ts': "send('orchestration.dispatchCommand');\nexec(['t3', 'auth', 'session', 'issue']);\n",
  });
  const problems = check(r);
  expect(problems.filter((p) => p.startsWith('apps/companion/src/a.ts'))).toHaveLength(3);
  expect(problems.filter((p) => p.startsWith('apps/companion/src/b.ts'))).toHaveLength(1);
  expect(problems.join('\n')).toContain('belongs only in packages/t3/**');
});

test('only the accounts entry reaches @agentlab/t3, through any file its imports lead to', () => {
  const r = tree({
    'packages/t3/package.json': manifest('@agentlab/t3'),
    'packages/t3/src/index.ts': 'export const t3 = 1;\n',
    'apps/backend/package.json': manifest('@agentlab/backend', ['@agentlab/t3']),
    'apps/backend/src/entry/accounts.ts': "import '../features/runs/utils/t3.ts';\n",
    'apps/backend/src/entry/hub.ts': "import '../features/runs/utils/t3.ts';\n",
    'apps/backend/src/entry/gate.ts': "import '../features/runs/utils/plain.ts';\n",
    'apps/backend/src/features/runs/utils/t3.ts': "import { t3 } from '@agentlab/t3';\nexport { t3 };\n",
    'apps/backend/src/features/runs/utils/plain.ts': 'export {};\n',
  });
  expect(check(r)).toEqual([
    'apps/backend/src/entry/hub.ts: reaches packages/t3/package.json; only the accounts entry reaches @agentlab/t3',
  ]);
});

test("the web app reads the hub's contracts as types and never declares their names again", () => {
  const r = tree({
    'packages/core/package.json': manifest('@agentlab/core'),
    'packages/core/src/hub.ts': 'export const Nav = 1;\nexport type Nav = number;\n',
    'packages/core/src/jobs.ts': 'export const JobView = 1;\n', // not the hub's: the web app may name its own
    'apps/web/src/api/client.ts': "import type { Nav } from '@agentlab/core/hub';\nexport const n: Nav = 1;\n",
    'apps/web/src/api/types.ts':
      "import { Nav } from '@agentlab/core/hub';\nexport interface Nav {\n  x: 1;\n}\ntype JobView = 1;\n",
  });
  expect(check(r)).toEqual([
    "apps/web/src/api/types.ts: imports @agentlab/core/hub as a value; the web app takes types, and values only from core's rules",
    "apps/web/src/api/types.ts: declares Nav, which the hub's contracts own",
  ]);
});

test("the web app takes values only from core's rule modules, which import no other value", () => {
  const r = tree({
    'packages/core/package.json': manifest('@agentlab/core'),
    'packages/core/src/watch-rules.ts': "import type { X } from './watch.ts';\nexport const OVER = ['done'];\n",
    'packages/core/src/channel-rules.ts': "import { z } from 'zod';\nimport { OVER } from './watch-rules.ts';\n",
    'apps/web/src/lib/watch.ts': "import { OVER } from '@agentlab/core/watch-rules';\nexport { OVER };\n",
    'apps/web/src/lib/docket.ts': "export { Board } from '@agentlab/core/docket';\n",
  });
  expect(check(r)).toEqual([
    'packages/core/src/channel-rules.ts: imports zod as a value; a rule module the web app bundles imports only types',
    "apps/web/src/lib/docket.ts: imports @agentlab/core/docket as a value; the web app takes types, and values only from core's rules",
  ]);
});

test('pairing with T3 and signing in to it go through @agentlab/t3/auth alone', () => {
  const r = tree({
    'packages/t3/package.json': manifest('@agentlab/t3'),
    'packages/t3/src/auth.ts':
      "run(['t3', 'auth', 'pairing', 'create']);\nfetch('/api/auth/browser-session');\nconst c = /^t3_session_/;\n",
    'apps/accounts/package.json': manifest('@agentlab/accounts'),
    'apps/accounts/src/pairing.ts': "sh.run('t3 auth pairing create --json');\n",
    'apps/agentctl/package.json': manifest('@agentlab/agentctl'),
    'apps/agentctl/src/hostagent.ts': "spawn(['t3', 'auth', 'pairing', 'create']);\nrun([...t3, 'project', 'add']);\n",
    'apps/gate/package.json': manifest('@agentlab/gate'),
    'apps/gate/src/t3.ts': 'fetch(`${base}/api/auth/session`);\n',
    'apps/hub/package.json': manifest('@agentlab/hub'),
    'apps/hub/src/t3open.ts': 'const named = /^t3_session_[\\w-]+$/;\n',
    'tests/hub/pairing/unit/t3open.test.ts': "const COOKIE = 't3_session_3773_sara';\n",
  });
  const problems = check(r);
  expect(problems.map((p) => p.split(':')[0])).toEqual([
    'apps/accounts/src/pairing.ts',
    'apps/agentctl/src/hostagent.ts',
    'apps/gate/src/t3.ts',
    'apps/hub/src/t3open.ts',
  ]);
});

test('tests live in tests/<app or package>/<feature>/<kind>, never beside the code', () => {
  const r = tree({
    'packages/log/package.json': manifest('@agentlab/log'),
    'packages/log/src/index.ts': 'export const x = 1;\n',
    'packages/log/src/index.test.ts': '',
    'apps/hub/package.json': manifest('@agentlab/hub'),
    'apps/hub/test/routes.test.ts': '',
    'scripts/x.test.ts': '',
    'tests/hub/routes/unit/routes.test.ts': "import '#backend/src/entry/hub.ts';\n",
    'tests/hub/routes/fixtures/a.json': '{}',
    'tests/hub/routes/loose.test.ts': '',
    'tests/hub/routes/checks/a.test.ts': '',
    'tests/hub/support/harness.ts': '',
    'tests/log/index/integration/index.test.ts': '',
    'tests/support/guard.ts': '',
    'tests/arch/ci/unit/deal.test.ts': '',
    'tests/gone/x/unit/x.test.ts': '',
  });
  expect(
    check(r)
      .map((p) => p.split(': ')[0] ?? '')
      .sort((a, b) => a.localeCompare(b)),
  ).toEqual([
    'apps/hub/test/routes.test.ts',
    'packages/log/src/index.test.ts',
    'scripts/x.test.ts',
    'tests/gone',
    'tests/hub/routes/checks',
    'tests/hub/routes/loose.test.ts',
  ]);
});

test("the lint plugin's known-breaks list stays empty", () => {
  const r = tree({
    'scripts/lint/known-breaks.json': JSON.stringify({
      'agentlab/zones': ['apps/hub/src/c.ts'],
      'agentlab/file-roles': ['apps/x.ts'],
    }),
  });
  expect(check(r)).toEqual([
    'scripts/lint/known-breaks.json: apps/hub/src/c.ts is listed as a break of agentlab/zones; fix it instead',
    'scripts/lint/known-breaks.json: apps/x.ts is listed as a break of agentlab/file-roles; fix it instead',
  ]);
});
