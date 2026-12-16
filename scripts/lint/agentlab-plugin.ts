// agentlab's own lint rules, an ESLint-style plugin oxlint loads through `jsPlugins` (run oxlint under Bun, which
// loads TypeScript): the path rules of the layout (packages, apps, features, tests) and the roles of a feature's files.
// A break listed in scripts/lint/known-breaks.json is not reported; that list stays empty (scripts/boundaries.ts).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { aliasesOf, aliasTarget } from '../../packages/platform/src/imports.ts';
import { workspaceMembers } from '../../packages/platform/src/workspace.ts';

interface Node {
  type: string;
  [key: string]: unknown;
}

interface Context {
  filename: string;
  report(problem: { node: Node; message: string }): void;
}

interface Rule {
  meta: { type: 'problem' | 'suggestion'; docs: { description: string } };
  create(context: Context): Record<string, (node: Node) => void>;
}

interface Repo {
  root: string;
  members: Map<string, string>; // @agentlab/<x> -> its folder, e.g. apps/backend
  breaks: Map<string, Set<string>>; // rule -> the files it may still break
  aliases: [string, string][]; // the root's package.json `imports`, e.g. ['#backend/', 'apps/backend/']
}

export const KNOWN_BREAKS = 'scripts/lint/known-breaks.json';

// the workspace a file is in: the nearest folder up whose package.json lists workspaces
const repos = new Map<string, Repo | null>();
function repoOf(dir: string): Repo | null {
  const cached = repos.get(dir);
  if (cached !== undefined) return cached;
  let found: Repo | null = null;
  const manifest = join(dir, 'package.json');
  if (existsSync(manifest) && 'workspaces' in (JSON.parse(readFileSync(manifest, 'utf8')) as object)) {
    const members = new Map(workspaceMembers(dir).map((m) => [m.name, m.dir]));
    const listed = existsSync(join(dir, KNOWN_BREAKS))
      ? (JSON.parse(readFileSync(join(dir, KNOWN_BREAKS), 'utf8')) as Record<string, string[]>)
      : {};
    const breaks = new Map(Object.entries(listed).map(([rule, files]) => [rule, new Set(files)]));
    found = { root: dir, members, breaks, aliases: aliasesOf(dir) };
  } else if (dirname(dir) !== dir) found = repoOf(dirname(dir));
  repos.set(dir, found);
  return found;
}

const posix = (path: string): string => path.split(sep).join('/');

// Where a repo-relative path sits: its top folder (packages, apps, tests) and the member or test folder under it.
interface Place {
  top: string;
  name: string;
  rest: string; // the path inside that member, e.g. src/features/docket/index.ts
}
function placeOf(rel: string): Place {
  const [top = '', name = '', ...rest] = rel.split('/');
  return { top, name, rest: rest.join('/') };
}

// the file an import names: as written, with an extension, or a folder's index
const files = new Map<string, string>();
function fileOf(root: string, rel: string): string {
  const key = `${root}\0${rel}`;
  const cached = files.get(key);
  if (cached !== undefined) return cached;
  const at =
    ['', '.ts', '.tsx', '/index.ts', '/index.tsx']
      .map((x) => rel + x)
      .find((p) => existsSync(join(root, p)) && statSync(join(root, p)).isFile()) ?? rel;
  files.set(key, at);
  return at;
}

interface Target {
  rel?: string; // repo-relative, when the import names a file of the repo
  member?: string; // the folder of the @agentlab/* member it names, e.g. packages/t3
  spec: string;
}
function targetOf(repo: Repo, file: string, spec: string): Target | undefined {
  if (spec.startsWith('.'))
    return { rel: fileOf(repo.root, posix(relative(repo.root, resolve(dirname(file), spec)))), spec };
  const aliased = aliasTarget(repo.aliases, posix(relative(repo.root, file)), spec);
  if (aliased !== undefined) return { rel: fileOf(repo.root, aliased), spec };
  const name = /^@agentlab\/[\w-]+/.exec(spec)?.[0];
  if (name) return { member: repo.members.get(name) ?? name, spec };
  return undefined;
}

// The app's own feature a path is in (apps/<a>/src/features/<f>/), and its layer: app, shared (src/shared and
// src/core, below every feature) or feature.
function featureOf(rel: string): { app: string; layer: 'feature' | 'app' | 'shared' | 'other'; feature?: string } {
  const m = /^apps\/([\w-]+)\/src\/(?:features\/([\w-]+)\/|(app|shared|core)\/)?/.exec(rel);
  if (!m) return { app: '', layer: 'other' };
  if (m[2]) return { app: m[1] ?? '', layer: 'feature', feature: m[2] };
  if (m[3] === 'app') return { app: m[1] ?? '', layer: 'app' };
  return { app: m[1] ?? '', layer: m[3] ? 'shared' : 'other' };
}

const WEB_PACKAGES = new Set(['packages/ui', 'packages/core']);

// The backend's deploy targets: each has its entry in src/entry/<target>.ts and nothing else. A
// feature is one folder for all of them (a target's folder inside one, src/features/<f>/<target>/, is code still to merge).
export const BACKEND_TARGETS = new Set([
  'accounts',
  'agent-tools',
  'channels',
  'companion',
  'docket',
  'gate',
  'host',
  'hub',
  't3-frontend',
]);

// The target a backend file belongs to, or undefined for code every target shares.
export function deployTargetOf(rel: string): string | undefined {
  const prefix = 'apps/backend/src/';
  if (!rel.startsWith(prefix)) return undefined;
  const inside = rel.slice(prefix.length).split('/');
  const [first = '', second = '', third = ''] = inside;
  const named = (name: string) => (BACKEND_TARGETS.has(name) ? name : undefined);
  if (first === 'entry') return named(second.replace(/\.ts$/, ''));
  if (first === 'features') return inside.length > 3 ? named(third) : undefined;
  return named(first);
}

// A backend feature's path inside the feature, without the folder of the target whose code it is.
function withoutTarget(inner: string): string {
  const [first = '', ...more] = inner.split('/');
  return BACKEND_TARGETS.has(first) && more.length > 0 ? more.join('/') : inner;
}

// What is wrong with one import, if anything.
function zoneProblem(from: string, to: Target, dynamic: boolean): string | undefined {
  const here = placeOf(from);
  const there = to.rel ? placeOf(to.rel) : undefined;
  const member = to.member ?? (there && ['apps', 'packages'].includes(there.top) ? `${there.top}/${there.name}` : '');
  const mine = `${here.top}/${here.name}`;
  const another = member !== '' && member !== mine;
  const outside = to.rel !== undefined && !to.rel.startsWith(`${mine}/`);
  if (here.top === 'packages') {
    if (member.startsWith('apps/')) return `imports ${to.spec}; a package never imports an app`;
    if (outside) return `${to.spec} reaches outside ${mine}; import its package`;
    return undefined;
  }
  if (here.top === 'tests') {
    if (there?.top === 'tests' && !['support', here.name].includes(there.name))
      return `imports ${to.spec}; a test reaches only its own app's tests and tests/support`;
    return undefined;
  }
  if (here.top !== 'apps') return undefined;
  if (to.spec.startsWith('#')) return `imports ${to.spec}; only tests reach an app through the root's #<app>/* imports`;
  if (member.startsWith('apps/') && another) return `imports ${to.spec}; an app never imports another app`;
  if (outside) return `${to.spec} reaches outside ${mine}; import its package`;
  const target = here.name === 'backend' ? deployTargetOf(from) : undefined;
  // a target's own file; what no target owns is checked by boundaries.ts, over what each entry reaches
  if (member === 'packages/t3' && target !== undefined && target !== 'accounts')
    return `imports ${to.spec}; only accounts reaches T3`;
  const theirs = target !== undefined && to.rel ? deployTargetOf(to.rel) : undefined;
  if (theirs !== undefined && theirs !== target)
    return `imports ${to.rel ?? to.spec}; a deploy target never imports another target's code`;
  if (here.name === 'web' && member.startsWith('packages/') && !WEB_PACKAGES.has(member))
    return `imports ${to.spec}; the web app imports only @agentlab/ui and @agentlab/core`;
  if (!to.rel) return undefined;
  const a = featureOf(from);
  const b = featureOf(to.rel);
  if (a.layer === 'shared' && (b.layer === 'feature' || b.layer === 'app'))
    return `imports ${to.rel}; shared code sits below the features and the app`;
  if (a.layer === 'feature' && b.layer === 'app') return `imports ${to.rel}; a feature never imports the app`;
  if (b.layer !== 'feature' || a.feature === b.feature) return undefined;
  const written = to.rel.slice(`apps/${b.app}/src/features/${b.feature ?? ''}/`.length);
  const inner = b.app === 'backend' ? withoutTarget(written) : written;
  if (inner.startsWith('utils/')) return `imports ${to.rel}; a feature's utils stay inside that feature`;
  // the app may load a feature's screen lazily, by its path
  const lazy = dynamic && a.layer === 'app';
  // a CLI's main.ts and a command compose the features' commands, which no index exports (that would loop the indexes)
  const composes =
    ['agentctl', 'local'].includes(here.name) && inner === 'command.ts' && /(?:^|\/)(?:main|command)\.ts$/.test(from);
  if (!/^index\.tsx?$/.test(inner) && !lazy && !composes)
    return `imports ${to.rel}; another feature is reached only through its index.ts`;
  return undefined;
}

type Visitors = Record<string, (node: Node) => void>;

// A rule's visitors for a file of the workspace. A file the known breaks list for the rule reports nothing, unless it
// no longer breaks it: then it says to take the file off the list.
function guarded(
  rule: string,
  context: Context,
  visitors: (repo: Repo, rel: string, report: Context['report']) => Visitors,
): Visitors {
  const file = resolve(context.filename);
  const repo = repoOf(dirname(file));
  if (!repo) return {};
  const rel = posix(relative(repo.root, file));
  if (!repo.breaks.get(rule)?.has(rel)) {
    return visitors(repo, rel, (problem) => {
      context.report(problem);
    });
  }
  let broken = false;
  const inner = visitors(repo, rel, () => {
    broken = true;
  });
  const exit = inner['Program:exit'];
  return {
    ...inner,
    'Program:exit': (node) => {
      exit?.(node);
      if (!broken) context.report({ node, message: `${rel} no longer breaks ${rule}; take it off ${KNOWN_BREAKS}` });
    },
  };
}

const sourceOf = (node: Node): string | undefined => {
  const source = node.source as Node | null | undefined;
  return source?.type === 'Literal' && typeof source.value === 'string' ? source.value : undefined;
};

const zones: Rule = {
  meta: {
    type: 'problem',
    docs: { description: 'packages, apps, features and tests import only what their layer may' },
  },
  create: (context) =>
    guarded('agentlab/zones', context, (repo, rel, report) => {
      const check = (dynamic: boolean) => (node: Node) => {
        const spec = sourceOf(node);
        const to = spec === undefined ? undefined : targetOf(repo, resolve(context.filename), spec);
        const problem = to && zoneProblem(rel, to, dynamic);
        if (problem) report({ node, message: problem });
      };
      return {
        ImportDeclaration: check(false),
        ExportNamedDeclaration: check(false),
        ExportAllDeclaration: check(false),
        ImportExpression: check(true),
      };
    }),
};

// The files a feature may hold, by name: a backend feature's roles (or `<qualifier>.<role>.ts`), its utils/ and
// migrations/; a web feature's screens/, hooks/, api/, state/, utils/ and components/. Each has an index.ts.
const BACKEND_ROLES = new Set([
  'command',
  'controller',
  'service',
  'repository',
  'schema',
  'machine',
  'jobs',
  'errors',
  'mcp',
  'cli',
  'client',
  'page',
  'checks',
  'layer',
  'types',
]);
const WEB_FOLDERS = new Set(['screens', 'hooks', 'api', 'state', 'utils', 'components']);
const BACKEND_FOLDERS = new Set(['utils', 'migrations']);

function roleProblem(rel: string): string | undefined {
  const m = /^apps\/([\w-]+)\/src\/features\/[\w-]+\/(.+)$/.exec(rel);
  if (!m) return undefined;
  const web = m[1] === 'web';
  const inner = m[1] === 'backend' ? withoutTarget(m[2] ?? '') : (m[2] ?? '');
  const [first = '', ...more] = inner.split('/');
  if (/^index\.tsx?$/.test(inner)) return undefined;
  if (more.length > 0) {
    if ((web ? WEB_FOLDERS : BACKEND_FOLDERS).has(first)) return undefined;
    return `${first}/ is not a feature's folder; use ${[...(web ? WEB_FOLDERS : BACKEND_FOLDERS)].join(', ')}`;
  }
  const role = /(?:^|\.)([a-z]+)\.ts$/.exec(first)?.[1] ?? '';
  if (!web && BACKEND_ROLES.has(role)) return undefined;
  return web
    ? `${first} sits loose in the feature; put it in ${[...WEB_FOLDERS].join(', ')}`
    : `${first} is no role; name it <role>.ts or <qualifier>.<role>.ts, or put it in utils/`;
}

const fileRoles: Rule = {
  meta: { type: 'suggestion', docs: { description: "a feature's files are its roles, utils and migrations" } },
  create: (context) =>
    guarded('agentlab/file-roles', context, (_repo, rel, report) => ({
      Program: (node) => {
        const problem = roleProblem(rel);
        if (problem) report({ node, message: problem });
      },
    })),
};

// Role files that hold one class, its types and constant data; a helper there is a one-liner.
const CLASS_ROLES =
  /^apps\/[\w-]+\/src\/features\/[\w-]+\/(?:(?!utils\/).+\/)?(?:[\w-]+\.)?(?:service|command|controller|repository|jobs|mcp|cli|client)\.ts$/;

function longFunction(node: Node | null | undefined): boolean {
  if (!node || !['FunctionDeclaration', 'ArrowFunctionExpression', 'FunctionExpression'].includes(node.type))
    return false;
  const body = node.body as Node;
  if (body.type !== 'BlockStatement') return false;
  const statements = body.body as Node[];
  return statements.length > 1 || (statements.length === 1 && statements[0]?.type !== 'ReturnStatement');
}

const noLooseHelpers: Rule = {
  meta: { type: 'suggestion', docs: { description: "a role file's helpers are one-liners; longer ones go to utils/" } },
  create: (context) =>
    guarded('agentlab/no-loose-helpers', context, (_repo, rel, report) => {
      if (!CLASS_ROLES.test(rel)) return {};
      const loose = (node: Node): void => {
        report({ node, message: "a helper longer than one expression; move it to the feature's utils/" });
      };
      const visit = (node: Node | null | undefined): void => {
        if (!node) return;
        if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration')
          visit(node.declaration as Node);
        else if (longFunction(node)) loose(node);
        else if (node.type === 'VariableDeclaration')
          for (const d of node.declarations as Node[]) if (longFunction(d.init as Node)) loose(d);
      };
      return {
        Program: (node) => {
          for (const statement of node.body as Node[]) visit(statement);
        },
      };
    }),
};

// The web app's look comes from the design system (packages/ui): no inline style, class name or raw colour.
const COLOUR = /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|(?:rgb|hsl)a?\(.*\))$/i;

const noRawStyle: Rule = {
  meta: { type: 'problem', docs: { description: 'the web app styles only through @agentlab/ui' } },
  create: (context) =>
    guarded('agentlab/no-raw-style', context, (_repo, rel, report) => {
      if (!rel.startsWith('apps/web/src/')) return {};
      return {
        JSXAttribute: (node) => {
          const name = (node.name as Node).name;
          const value = node.value as Node | null;
          const written =
            value?.type === 'Literal' || (value?.expression as Node | undefined)?.type === 'TemplateLiteral';
          if (name === 'style') report({ node, message: 'an inline style; style through @agentlab/ui' });
          if (name === 'className' && written) report({ node, message: 'a class name; style through @agentlab/ui' });
        },
        Literal: (node) => {
          if (typeof node.value === 'string' && COLOUR.test(node.value.trim()))
            report({ node, message: `a raw colour ${node.value}; colours are @agentlab/ui's theme roles` });
        },
      };
    }),
};

const plugin = {
  meta: { name: 'agentlab' },
  rules: {
    zones,
    'file-roles': fileRoles,
    'no-loose-helpers': noLooseHelpers,
    'no-raw-style': noRawStyle,
  },
};

export default plugin;
