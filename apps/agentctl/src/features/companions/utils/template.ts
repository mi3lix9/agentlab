// The companion template: what it is made of, the record of each companion's update, and the words of its asks.
import { basename, join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { isObject, REPO, str, type Json } from '@/core/util.ts';

export type Outcome = 'up-to-date' | 'merged' | 'conflict' | 'skipped' | 'reverted' | 'would-update';

// One companion's template update, as kept in <data>/rendered/companions-template.json.
export interface Result {
  template_from: string;
  template_to: string;
  result: Outcome;
  detail: string;
  files?: string; // conflict, or the Python files a move to TypeScript left to port; dropped before saving
  python_changes?: string; // the move to TypeScript: the checkout's own Python commits (from..to) for its agent to port
  asked_agent?: string;
  at?: string;
}

export const BRANCH = 'template';
export const PREBUILT = join(REPO, 'dist', 'companion-template'); // the release build's copy, with its bun.lock
// What of the template a checkout never gets
export const IGNORED = new Set(['node_modules', '.git', 'dist', 'Dockerfile']);
export const START_TIMEOUT_S = 300; // a changed lock means an install before the bot starts
export const SETTLE_S = 2; // running this long after the restart without failing counts as started (it reports running once wired)
export const POLL_S = 0.25; // a look is one small file
export const AUTHOR = ['-c', 'user.name=agentlab', '-c', 'user.email=agentlab@localhost', '-c', 'commit.gpgsign=false'];

export const BACKEND = 'apps/backend';
export const ENTRY = `${BACKEND}/src/entry/companion.ts`; // the program a companion runs
export const README = `${BACKEND}/docs/companion.md`; // the checkout's README ("Changing your companion")
export const TESTS = 'tests/backend';
// Tests that check the repo's own tree (the host's release paths, the agent image's scripts), which a checkout has none of.
export const NOT_SHIPPED = [
  'tests/backend/core/unit/host-settings.test.ts',
  'tests/backend/toolbox/unit/image-scripts.test.ts',
  'tests/backend/companions/integration/template-tests.test.ts', // builds the template, from the repo
];
// A fixture folder outside tests/backend that a shipped test reads by path.
export const TEST_FIXTURES = 'tests/platform/companion/fixtures';
export const MIGRATIONS = `${BACKEND}/drizzle`; // one folder per database, read by path (src/core/database.ts)
// The folders of support files a companion's own tests may use (the template ships each with what it imports)
export const SUPPORT = ['tests/support', `${TESTS}/support`];
// What the companion's tests share, fixtures they read by path included
export const TEST_SUPPORT = `${TESTS}/support/companion`;
// The test guard the repo's bunfig.toml preloads, and the watch thread it starts: without them no `bun test` runs.
export const TEST_GUARD = ['tests/support/guard.ts', 'scripts/test-watch.ts'];
// The preload the repo's bunfig.toml adds for agentctl's tests: the template ships none of agentctl, so its bunfig.toml is the repo's without it.
export const AGENTCTL_PRELOAD = './tests/agentctl/support/preload.ts';
export const VIEWS = '/run/agentlab-template'; // root's, world-traversable: where an owner reaches a checkout

// What the template is made of, repo-relative.
export interface Parts {
  code: string[]; // the files of apps/backend the companion's entry reaches
  packages: string[]; // the packages those files import (and the ones they use), as folders
  tests: string[]; // the tests that reach nothing of the backend or the packages but those, and every file they reach
  dependencies: Record<string, string>; // what the checkout installs: the backend's versions of what these files import
}

export interface Manifest {
  dependencies?: Record<string, string>;
}

// Whether a file of the template folder goes into a checkout.
export const keep = (src: string): boolean => !IGNORED.has(basename(src));

// The test files of the repo that the template can run (an e2e test needs built images): `files` are relative to TESTS.
export const testFiles = (files: string[]): string[] =>
  files
    .filter((f) => f.endsWith('.test.ts') && !f.split('/').includes('e2e') && !f.split('/').includes('node_modules'))
    .map((f) => `${TESTS}/${f}`)
    .sort();

// The package folder ('packages/core') a repo file is in, or ''.
export const packageOf = (f: string): string => /^packages\/[^/]+/.exec(f)?.[0] ?? '';

export const manifestText = (value: Json): string => `${JSON.stringify(value, null, 2)}\n`;

// The one record of every companion's template update; in rendered/ so the hub reads it too (read-only).
export const statePath = (cfg: Cluster): string => join(cfg.data, 'rendered', 'companions-template.json');

// The record agentctl kept in state/ before the hub read it from rendered/.
export const oldStatePath = (cfg: Cluster): string => join(cfg.data, 'state', 'companions-template.json');

// The seconds of a step as a line shows them.
export const took = (s: number): string => `${s.toFixed(1)}s`;

// Where the agent's running container mounts each host path: the deepest bind holding it wins; null when none does.
export const mountMap = (mounts: unknown): ((hostPath: string) => string | null) => {
  const binds = (Array.isArray(mounts) ? mounts : [])
    .filter(isObject)
    .map((m): [string, string] => [str(m['Source']).replace(/\/+$/, ''), str(m['Destination']).replace(/\/+$/, '')])
    .filter(([s, d]) => s && d)
    .sort((a, b) => b[0].length - a[0].length);
  return (p) => {
    for (const [s, d] of binds) if (p === s || p.startsWith(`${s}/`)) return d + p.slice(s.length);
    return null;
  };
};

// Short status lines for companions whose template isn't simply up to date.
export const summaryOf = (record: Json): string[] => {
  const out: string[] = [];
  for (const [name, r] of Object.entries(record)) {
    if (!isObject(r) || r['result'] === undefined || r['result'] === 'up-to-date') continue;
    const detail = typeof r['detail'] === 'string' && r['detail'] ? ` (${r['detail']})` : '';
    out.push(`${name}: template ${str(r['result'])} ${str(r['template_from'])}..${str(r['template_to'])}${detail}`);
  }
  return out;
};

export const mergeAsk = (name: string, files: string): string =>
  `agentlab's companion template has an update for ${name} that conflicts with your own changes in: ${files}.\n` +
  `Merge it in /workspace/companions/${name}: \`git merge template\`, then resolve each conflict so that your behaviour stays\n` +
  "and every template fix lands too. Where both sides fix the same thing, take the template's version, so later updates\n" +
  `merge cleanly. Then \`companion test ${name}\`, commit, \`companion restart ${name}\`, and check \`companion status ${name}\`\n` +
  `and \`companion logs ${name}\`. If a conflict needs a decision only the person can make, stop and ask them.`;

export const portAsk = (name: string, files: string, changes: string): string =>
  `agentlab's companion template moved from Python to TypeScript, and ${name}'s checkout in /workspace/companions/${name}\n` +
  `now runs the TypeScript one. Your own changes to the Python version are not in it yet: \`git diff ${changes.replace('..', ' ')}\`\n` +
  `shows them (in: ${files}). Port each to the TypeScript code (src/ and packages/) so the companion behaves as it did,\n` +
  `leaving the template's code as it is otherwise. Then \`companion test ${name}\`, commit, \`companion restart ${name}\`, and\n` +
  `check \`companion status ${name}\` and \`companion logs ${name}\`. If a change needs a decision only the person can make, stop\n` +
  'and ask them.';
