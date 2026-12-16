// The files a program reaches through its imports and its `new URL('./file', import.meta.url)` references (a worker it
// starts): what a bundle is made of, what `apply` can run, and what a service's
// code key and the companion template are made from. Relative imports, an app's `@/` imports, the root's `#` imports
// and workspace packages (where Bun resolves them, else the whole member) are followed; third-party packages are not,
// the lock stands for them.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
// by path: CI's selection reads this before anything is installed
import { workspaceMembers } from './workspace.ts';

const SOURCE = /\.(ts|tsx|js|mjs)$/;
const BUILTIN = new Set(builtinModules);
// A file a module names by a relative path from itself: `new Worker(new URL('worker.ts', import.meta.url))`.
const URL_REFERENCE = /new\s+URL\(\s*(['"])([^'"`$]+)\1\s*,\s*import\.meta\.url\s*\)/g;

// Every file under `dir` (relative to `root`), for a package that can't be resolved to the files it was imported by.
function filesUnder(root: string, dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(root, rel));
    else out.push(rel);
  }
  return out;
}

// The name of the third-party package an import names (`@scope/name` or `name`), or null for anything else.
function packageOf(path: string): string | null {
  if (/^(\.|#|@\/|node:|bun:|@agentlab\/)/.test(path)) return null;
  const [first = '', second] = path.split('/');
  const name = first.startsWith('@') && second ? `${first}/${second}` : first;
  return BUILTIN.has(name) ? null : name;
}

export interface ImportGraph {
  // The files `entries` (relative to the root) reach, themselves included, sorted; the files in `leave` are not entered.
  reach: (entries: readonly string[], leave?: readonly string[]) => string[];
  // The third-party packages `files` import.
  packages: (files: readonly string[]) => string[];
}

// What the root's package.json `imports` ('#backend/*': './apps/backend/*') map a `#` import to, repo-relative.
export function aliasesOf(top: string): [string, string][] {
  try {
    const manifest = JSON.parse(readFileSync(join(top, 'package.json'), 'utf8')) as {
      imports?: Record<string, string>;
    };
    return Object.entries(manifest.imports ?? {})
      .filter(([k, v]) => k.endsWith('/*') && v.endsWith('/*'))
      .map(([k, v]) => [k.slice(0, -1), v.slice(0, -1).replace(/^\.\//, '')]);
  } catch {
    return [];
  }
}

// The repo-relative path an alias import names, or undefined for any other import: `@/x` is src/x of the app the
// importing file is in (each app's tsconfig.json has it), `#<name>/x` is what `aliases` (aliasesOf) map it to.
export function aliasTarget(aliases: readonly [string, string][], file: string, spec: string): string | undefined {
  if (spec.startsWith('@/')) {
    const app = /^apps\/[\w-]+/.exec(file)?.[0];
    return app ? `${app}/src/${spec.slice(2)}` : undefined;
  }
  const alias = aliases.find(([prefix]) => spec.startsWith(prefix));
  return alias ? `${alias[1]}${spec.slice(alias[0].length)}` : undefined;
}

// The imports of the files under `root`, read once per file: a graph answers many questions over one tree.
export function importGraph(root: string): ImportGraph {
  const top = realpathSync(root);
  const members = new Map(workspaceMembers(root).map((m) => [m.name, m.dir]));
  const aliases = aliasesOf(top);
  const ts = new Bun.Transpiler({ loader: 'ts' });
  const tsx = new Bun.Transpiler({ loader: 'tsx' });
  const direct = new Map<string, { files: string[]; packages: string[] }>();

  const isFile = (rel: string): boolean => existsSync(join(top, rel)) && statSync(join(top, rel)).isFile();

  const read = (file: string): { files: string[]; packages: string[] } => {
    const out = { files: [] as string[], packages: [] as string[] };
    if (!SOURCE.test(file) || !isFile(file)) return out; // a file that is not there (a partial release) reaches nothing
    const text = readFileSync(join(top, file), 'utf8');
    const scan = file.endsWith('x') ? tsx : ts;
    for (const [, , path = ''] of text.matchAll(URL_REFERENCE)) {
      const target = relative(top, resolve(top, dirname(file), path));
      if (isFile(target)) out.files.push(target);
    }
    for (const { path } of scan.scanImports(text)) {
      const third = packageOf(path);
      if (third) out.packages.push(third);
      if (path.startsWith('.')) {
        const target = relative(top, resolve(top, dirname(file), path));
        if (isFile(target)) out.files.push(target);
        continue;
      }
      if (path.startsWith('node:') || path.startsWith('bun:')) continue;
      const target = aliasTarget(aliases, file, path);
      if (target !== undefined) {
        if (isFile(target)) out.files.push(target);
        continue;
      }
      let found: string;
      try {
        found = relative(top, realpathSync(Bun.resolveSync(path, join(top, dirname(file)))));
      } catch {
        // not installed here: a workspace package counts by its whole folder
        const dir = members.get(path.split('/').slice(0, 2).join('/'));
        if (dir) out.files.push(...filesUnder(top, dir));
        continue;
      }
      if (!found.startsWith('..') && !found.split('/').includes('node_modules')) out.files.push(found);
    }
    return out;
  };
  const of = (file: string): { files: string[]; packages: string[] } => {
    let got = direct.get(file);
    if (!got) {
      got = read(file);
      direct.set(file, got);
    }
    return got;
  };

  return {
    reach(entries, leave = []) {
      const seen = new Set<string>();
      const visit = (file: string): void => {
        if (seen.has(file) || leave.includes(file)) return;
        seen.add(file);
        for (const next of of(file).files) visit(next);
      };
      for (const entry of entries) visit(entry);
      return [...seen].sort();
    },
    packages(files) {
      return [...new Set(files.flatMap((f) => of(f).packages))].sort();
    },
  };
}

// The files `entries` (relative to `root`) reach, themselves included, sorted; the files in `leave` are not entered.
export function importedFiles(root: string, entries: readonly string[], leave: readonly string[] = []): string[] {
  return importGraph(root).reach(entries, leave);
}
