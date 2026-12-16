// The workspace's architecture rules that need more than one file to see (archcheck's, from the Python parts' days):
// what each member lists, package cycles, which code lives in one place only, where tests live. The rules one import
// shows are the lint plugin's (scripts/lint/agentlab-plugin.ts). Usage: bun scripts/boundaries.ts [root]
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { KNOWN_BREAKS } from './lint/agentlab-plugin.ts';
// by path: the members are read the way CI's selection reads them, before anything is installed
import { importGraph } from '../packages/platform/src/imports.ts';
import { workspaceMembers } from '../packages/platform/src/workspace.ts';

interface Member {
  name: string; // @agentlab/<x>
  dir: string; // repo-relative, e.g. packages/platform
  kind: 'package' | 'app';
  deps: Set<string>; // the @agentlab/* it lists
}

interface OnlyIn {
  pattern: RegExp;
  allowed: string[]; // globs of repo-relative paths
  why: string;
}

const ONLY_IN: OnlyIn[] = [
  {
    pattern: /\bcreateHmac\(/,
    // GOWA's webhook signature, checked where the webhook arrives (and made by the tests' fake GOWA)
    allowed: [
      'packages/platform/src/auth/**',
      'packages/platform/src/chat/whatsapp/link.ts',
      'packages/platform/src/chat/whatsapp/fake.ts',
    ],
    why: 'keys and MACs are derived in @agentlab/platform/auth alone',
  },
  {
    pattern: /\brenameSync\(/,
    allowed: ['packages/platform/src/files/**', 'apps/backend/docker/**'], // the companion launcher imports only node:*
    why: 'files are replaced through @agentlab/platform/files (atomic, secrets 0600 from creation)',
  },
  {
    pattern: /\bnew (Queue|Worker|FlowProducer|QueueEvents)\((?!new URL\()/, // a thread Worker takes its module's URL
    allowed: ['packages/platform/src/queue/**'],
    why: 'queues and workers come from @agentlab/platform/queue, so every job gets the same retries and stalled-job recovery',
  },
  {
    pattern: /creationSource|relationshipToParent/,
    allowed: ['packages/t3/src/db/**', 'packages/t3/src/cli.ts'], // and the source a message @agentlab/t3 sends names
    why: "which chat is a worker or a subagent: @agentlab/t3/db's isWorker, isSubagent",
  },
  {
    pattern:
      /orchestration\.dispatchCommand|['"]thread['"],\s*['"](start|send)['"]|['"]project['"],\s*['"]add['"]|['"]auth['"],\s*['"](session|pairing)['"]|['"]t3 (auth|thread|project)\b/,
    allowed: ['packages/t3/**'],
    why: "T3's CLI and RPC are called by @agentlab/t3 alone (typed errors, one wide event per action)",
  },
  {
    // T3's browser sign-in: its session cookie, its session check and its one-time credential's redemption
    pattern: /t3_session_|\/api\/auth\/(session|browser-session)/,
    allowed: ['packages/t3/**', 'tests/backend/support/gate/harness.ts'],
    why: 'pairing and sign-in to T3 go through @agentlab/t3/auth alone (typed errors, one wide event per call)',
  },
  {
    pattern: /server-runtime\.json/,
    allowed: [
      'packages/t3/**',
      'tests/support/accounts/t3-sim.ts',
      'apps/backend/src/features/t3-frontend/build.service.ts',
    ],
    why: 'when T3 restarted is read by @agentlab/t3 (serverStarted, its restart rule) alone; the host reads which version runs, to build the frontend for it (the host reaches no @agentlab/t3)',
  },
  {
    pattern:
      /import\s*\{[^}]*\b(readT3|openT3|Run|Thread|Message|Request|TurnItem|Project)\b[^}]*\}\s*from\s*['"]@agentlab\/t3\/db['"]/,
    allowed: ['packages/t3/**'],
    why: "T3's database is queried by @agentlab/t3/db's reads, run through @agentlab/t3",
  },
  {
    pattern: /from ['"]bun:sqlite['"]/,
    // beside them: @agentlab/platform/changes, which writes a service's changes table through the connection it is given,
    // and @agentlab/platform/db, which opens and migrates the file for the module that owns its schema
    allowed: [
      'packages/t3/src/db/**',
      'packages/platform/src/companion/**',
      'packages/platform/src/changes/**',
      'packages/platform/src/db/**',
      'apps/agentctl/src/features/backups/sqlite.service.ts', // the backups' consistent copies of live databases
      'apps/backend/src/core/database.ts', // the one Database service every target opens its database through
      'apps/backend/src/core/migrate/**', // the first-start migrations read the old databases they carry over
      'apps/backend/src/features/*/*repository.ts', // a feature's repositories own its databases' queries
      'apps/backend/src/features/*/utils/*-db.ts', // and the helpers that open and upgrade a database it does not own
    ],
    why: 'a database is opened by the package or db module that owns its schema',
  },
];

// A job's data is kept in its queue's append-only file: no secret value may be part of it.
const JOB_SECRET = /\b(value|token|password|secret)\s*:\s*z\./;

// per extension: a .ts file's `<T>(v: T) =>` is JSX to the tsx loader, and the rest of the file then misparses
const transpilers = { ts: new Bun.Transpiler({ loader: 'ts' }), tsx: new Bun.Transpiler({ loader: 'tsx' }) };
const transpilerFor = (file: string): Bun.Transpiler => (file.endsWith('.tsx') ? transpilers.tsx : transpilers.ts);

function members(root: string): Member[] {
  return workspaceMembers(root).map((m) => ({
    name: m.name,
    dir: m.dir,
    kind: m.dir.startsWith('apps/') ? 'app' : 'package',
    deps: new Set(m.deps),
  }));
}

function sources(root: string, dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string): void => {
    for (const entry of readdirSync(abs)) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      const path = join(abs, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry)) out.push(path);
    }
  };
  walk(join(root, dir));
  return out.sort();
}

function cycles(list: Member[]): string[] {
  const byName = new Map(list.map((m) => [m.name, m]));
  const problems: string[] = [];
  const done = new Set<string>();
  const visit = (name: string, path: string[]): void => {
    if (path.includes(name)) {
      problems.push(`package cycle: ${[...path.slice(path.indexOf(name)), name].join(' -> ')}`);
      return;
    }
    if (done.has(name)) return;
    for (const dep of byName.get(name)?.deps ?? []) visit(dep, [...path, name]);
    done.add(name);
  };
  for (const m of list) visit(m.name, []);
  return problems;
}

// The hub's web app reads the hub's answers as the contracts' types: it imports them as types only and never declares
// one of their names again by hand. Values it takes only from core's rule modules, which import no other value (no
// Zod), so the rules the backends check are the ones the web shows and nothing else of the workspace is bundled.
const WEB = 'apps/web/src';
const HUB_CONTRACTS = /^packages\/core\/src\/hub(?:-[a-z]+)?\.ts$/;
const WEB_VALUES = /^@agentlab\/(?:core\/(?:[a-z]+-rules|chat-apps|emoji)|ui(?:\/[\w.]+)?)$/;
const WEB_PACKAGES = /^@agentlab\/(?:core|ui)(?:\/|$)/;
const RULES = /^packages\/core\/src\/(?:[a-z]+-rules|chat-apps|emoji)\.ts$/;

function webProblems(root: string, contracts: string[]): string[] {
  if (!existsSync(join(root, WEB))) return [];
  const names = new Set<string>();
  for (const file of contracts) {
    const rel = relative(root, file).split(sep).join('/');
    if (!HUB_CONTRACTS.test(rel)) continue;
    for (const m of readFileSync(file, 'utf8').matchAll(/^export (?:const|type) (\w+)/gm)) names.add(m[1] ?? '');
  }
  const problems: string[] = [];
  for (const file of contracts) {
    const rel = relative(root, file).split(sep).join('/');
    if (!RULES.test(rel)) continue;
    for (const m of readFileSync(file, 'utf8').matchAll(/^import\s+(?!type\b)[^;]*?from\s+'([^']+)'/gm)) {
      if (!/^\.\/[a-z]+-rules\.ts$/.test(m[1] ?? ''))
        problems.push(`${rel}: imports ${m[1]} as a value; a rule module the web app bundles imports only types`);
    }
  }
  for (const file of sources(root, WEB)) {
    const rel = relative(root, file).split(sep).join('/');
    const code = readFileSync(file, 'utf8');
    for (const m of code.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+'(@agentlab\/[^']+)'/gm)) {
      if (WEB_PACKAGES.test(m[1] ?? '') && !WEB_VALUES.test(m[1] ?? ''))
        problems.push(`${rel}: imports ${m[1]} as a value; the web app takes types, and values only from core's rules`);
    }
    for (const m of code.matchAll(/^(?:export\s+)?(?:interface|type)\s+(\w+)\b/gm)) {
      if (names.has(m[1] ?? '')) problems.push(`${rel}: declares ${m[1]}, which the hub's contracts own`);
    }
  }
  return problems;
}

export function check(root: string): string[] {
  const list = members(root);
  const byName = new Map(list.map((m) => [m.name, m]));
  const problems = cycles(list.filter((m) => m.kind === 'package'));
  for (const m of list) {
    for (const dep of m.deps) {
      const target = byName.get(dep);
      if (!target) problems.push(`${m.dir}/package.json: ${dep} is not in the workspace`);
      else if (m.kind === 'package' && target.kind === 'app')
        problems.push(`${m.dir}: a package depends on app ${dep}`);
      else if (m.kind === 'app' && target.kind === 'app') problems.push(`${m.dir}: an app depends on app ${dep}`);
    }
    for (const file of sources(root, m.dir)) {
      const rel = relative(root, file).split(sep).join('/');
      const code = readFileSync(file, 'utf8');
      const transpiler = transpilerFor(file);
      for (const { path } of transpiler.scanImports(code)) {
        if (!path.startsWith('@agentlab/')) continue;
        const name = path.split('/').slice(0, 2).join('/');
        if (name !== m.name && !m.deps.has(name))
          problems.push(`${rel}: imports ${name}, which ${m.dir} does not list`);
      }
      for (const rule of ONLY_IN) {
        if (rule.pattern.test(code) && !rule.allowed.some((g) => new Bun.Glob(g).match(rel))) {
          problems.push(`${rel}: ${rule.pattern.source} belongs only in ${rule.allowed.join(', ')}: ${rule.why}`);
        }
      }
      if (code.includes('defineJob(') && JOB_SECRET.test(code)) {
        problems.push(`${rel}: a job schema names a secret field; secrets never enter a queue`);
      }
    }
  }
  const contracts = byName.get('@agentlab/core');
  problems.push(...webProblems(root, contracts ? sources(root, contracts.dir) : []));
  problems.push(...t3Problems(root, list), ...testsMirror(root, list), ...listedBreaks(root));
  return problems;
}

// T3 is reached by the accounts service alone: no other backend entry reaches a file of @agentlab/t3 through its imports.
function t3Problems(root: string, list: Member[]): string[] {
  const t3 = list.find((m) => m.name === '@agentlab/t3');
  const entries = join(root, 'apps/backend/src/entry');
  if (!t3 || !existsSync(entries)) return [];
  const graph = importGraph(root);
  const problems: string[] = [];
  for (const f of readdirSync(entries, { recursive: true, encoding: 'utf8' })) {
    if (!f.endsWith('.ts') || f === 'accounts.ts') continue; // the accounts entry's own file
    const entry = `apps/backend/src/entry/${f}`;
    const reached = graph.reach([entry]).find((r) => r.startsWith(`${t3.dir}/`));
    if (reached) problems.push(`${entry}: reaches ${reached}; only the accounts entry reaches @agentlab/t3`);
  }
  return problems;
}

// Where tests live: tests/<app or package>/<feature>/{unit,integration,e2e,fixtures}, what several features of one
// app share in tests/<app>/support, the harness in tests/support and the scripts' own tests in tests/arch. No test
// sits beside the code it tests.
const TEST_FILE = /\.(test|spec)\.tsx?$/;
const TEST_KINDS = new Set(['unit', 'integration', 'e2e', 'fixtures']);

function testsMirror(root: string, list: Member[]): string[] {
  const problems: string[] = [];
  for (const top of ['apps', 'packages', 'scripts']) {
    if (!existsSync(join(root, top))) continue;
    for (const f of readdirSync(join(root, top), { recursive: true, encoding: 'utf8' })) {
      if (TEST_FILE.test(f) && !f.split('/').includes('node_modules'))
        problems.push(`${top}/${f}: a test beside the code; tests live in tests/<app or package>/<feature>/`);
    }
  }
  const tests = join(root, 'tests');
  if (!existsSync(tests)) return problems;
  const named = new Set([...list.map((m) => m.dir.split('/').at(-1) ?? ''), 'support', 'arch']);
  const dirs = (abs: string) => readdirSync(abs, { withFileTypes: true }).filter((e) => e.isDirectory());
  for (const x of dirs(tests)) {
    if (!named.has(x.name)) {
      problems.push(`tests/${x.name}: names no app or package; tests live in tests/<app or package>/<feature>/`);
      continue;
    }
    if (x.name === 'support') continue;
    for (const feature of dirs(join(tests, x.name))) {
      if (feature.name === 'support') continue;
      for (const e of readdirSync(join(tests, x.name, feature.name), { withFileTypes: true })) {
        if (!e.isDirectory() || !TEST_KINDS.has(e.name))
          problems.push(
            `tests/${x.name}/${feature.name}/${e.name}: a feature's tests are in unit/, integration/, e2e/ and fixtures/`,
          );
      }
    }
  }
  return problems;
}

// The lint plugin's known-breaks list (scripts/lint/known-breaks.json) stays empty: every rule holds for every file, and
// a break is fixed rather than listed.
function listedBreaks(root: string): string[] {
  const file = join(root, KNOWN_BREAKS);
  if (!existsSync(file)) return [];
  const listed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string[]>;
  return Object.entries(listed).flatMap(([rule, files]) =>
    files.map((f) => `${KNOWN_BREAKS}: ${f} is listed as a break of ${rule}; fix it instead`),
  );
}

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? join(import.meta.dir, '..'));
  const problems = check(root);
  for (const p of problems) process.stderr.write(`${p}\n`);
  process.stdout.write(problems.length ? `boundaries: ${problems.length} problem(s)\n` : 'boundaries ok\n');
  process.exit(problems.length ? 1 : 0);
}
