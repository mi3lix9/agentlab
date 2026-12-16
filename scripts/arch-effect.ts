// The rules of arch-check that measure "Effect everywhere" and the shape of a feature (owner decisions "One backend",
// "Feature file roles" and "core/ instead of utils/"): I/O only inside an Effect, every feature a set of Context.Service
// classes with Layers, tagged errors, and one class per role file. They read the code with Bun's transpiler (comments and
// types gone) and a small scanner for brackets and strings; none of them runs the code.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Violation } from './arch-check.ts';
import { BACKEND_TARGETS } from './lint/agentlab-plugin.ts';

type Found = Omit<Violation, 'place'>;

const transpilers = { ts: new Bun.Transpiler({ loader: 'ts' }), tsx: new Bun.Transpiler({ loader: 'tsx' }) };

export const CODE_APPS = ['backend', 'agentctl', 'local'];
const IO_PACKAGES = ['packages/core', 'packages/platform', 'packages/t3'];
// the files a class role may hold, and the suffix its one class ends in
const CLASS_ROLES: Record<string, string> = {
  service: 'Service',
  repository: 'Repository',
  controller: 'Controller',
  command: 'Command',
  jobs: 'Jobs',
  client: 'Client',
  mcp: 'Mcp',
  cli: 'Cli',
};
const OTHER_ROLES = new Set(['schema', 'errors', 'machine', 'page', 'checks']);
const ROLE_FILE = /^(?:[\w-]+\.)?([a-z]+)\.ts$/;
const INGRESS = new Set(['controller', 'command', 'mcp', 'cli']);

const codeOf = (root: string, file: string): string =>
  (file.endsWith('.tsx') ? transpilers.tsx : transpilers.ts).transformSync(readFileSync(join(root, file), 'utf8'));

// ---- a scanner that skips strings, templates and regex literals, to find where a bracket closes ----

// the index just after the string, template or regex literal that starts at i, or i when none does
function literalEnd(code: string, i: number, before: string): number {
  const c = code[i];
  if (c === "'" || c === '"') {
    let j = i + 1;
    while (j < code.length && code[j] !== c) j += code[j] === '\\' ? 2 : 1;
    return j + 1;
  }
  if (c === '`') {
    let j = i + 1;
    while (j < code.length && code[j] !== '`') {
      if (code[j] === '\\') j += 2;
      else if (code[j] === '$' && code[j + 1] === '{') j = closeOf(code, j + 1) + 1;
      else j++;
    }
    return j + 1;
  }
  if (c === '/' && code[i + 1] !== '/' && code[i + 1] !== '*' && /[(,=:[!&|?{};]/.test(before)) {
    let j = i + 1;
    let inClass = false;
    while (j < code.length && (code[j] !== '/' || inClass)) {
      if (code[j] === '\\') j++;
      else if (code[j] === '[') inClass = true;
      else if (code[j] === ']') inClass = false;
      j++;
    }
    return j + 1;
  }
  return i;
}

// the index of the bracket that closes the one at `open`
function closeOf(code: string, open: number): number {
  let depth = 0;
  let before = '(';
  for (let i = open; i < code.length;) {
    const end = literalEnd(code, i, before);
    if (end !== i) {
      before = 'a';
      i = end;
      continue;
    }
    const c = code[i] ?? '';
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth === 0) return i;
    if (!/\s/.test(c)) before = c;
    i++;
  }
  return code.length;
}

// the code with the inside of its strings, templates and regex literals blanked (same length), so a word in one is not a call
function scrub(code: string): string {
  let out = '';
  let before = '(';
  for (let i = 0; i < code.length;) {
    if (code[i] === '`') {
      let j = i + 1;
      out += '`';
      while (j < code.length && code[j] !== '`') {
        if (code[j] === '\\') {
          out += '  ';
          j += 2;
        } else if (code[j] === '$' && code[j + 1] === '{') {
          const end = closeOf(code, j + 1);
          out += `\${${scrub(code.slice(j + 2, end))}}`;
          j = end + 1;
        } else {
          out += code[j] === '\n' ? '\n' : ' ';
          j++;
        }
      }
      out += '`';
      i = j + 1;
      before = 'a';
      continue;
    }
    const end = literalEnd(code, i, before);
    if (end !== i) {
      out += `${code[i]}${' '.repeat(Math.max(0, end - i - 2))}${code[end - 1]}`;
      i = end;
      before = 'a';
      continue;
    }
    out += code[i];
    if (!/\s/.test(code[i] ?? '')) before = code[i] ?? '';
    i++;
  }
  return out;
}

// ---- effect-io ----

interface Marker {
  kind: string;
  pattern: RegExp;
}

const marker = (kind: string, pattern: RegExp): Marker => ({ kind, pattern });
// what reaches outside the process: the rule counts each use outside an Effect
const IO_WRITES: Marker[] = [
  marker(
    'sqlite',
    /\bnew\s+Database\s*\(|(?<![\w$])(?:[\w$]+\.)*(?:db|tx|\$client)\.(?:select|selectDistinct|insert|update|delete|run|get|all|transaction|query|prepare|exec|batch)\s*\(/g,
  ),
  marker(
    'fs write',
    /(?<![.\w])(?:writeFileSync|appendFileSync|mkdirSync|rmSync|renameSync|unlinkSync|copyFileSync|cpSync|chmodSync|chownSync|symlinkSync|truncateSync|writeFile|appendFile|mkdir|unlink|copyFile|chmod|chown|symlink|writeJson|writeInPlace)\s*\(|\bBun\.write\s*\(/g,
  ),
  marker('fetch', /(?<![.\w])fetch\s*\(|\bnew\s+(?:WebSocket|EventSource)\s*\(/g),
  marker(
    'process',
    /\bBun\.spawn(?:Sync)?\s*\(|(?<![.\w])(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*\(/g,
  ),
  marker('bullmq', /\bnew\s+(?:Queue|Worker|QueueEvents|FlowProducer)\s*\(/g),
  marker(
    'socket',
    /\bBun\.(?:listen|connect|serve)\s*\(|\bnet\.(?:connect|createServer|createConnection)\s*\(|(?<![.\w])createServer\s*\(|\.listen\s*\(|\bnew\s+Socket\s*\(/g,
  ),
  marker('timer', /(?<![.\w])(?:setInterval|setTimeout)\s*\(|\bBun\.sleep\s*\(/g),
];
// what a pure helper may not do either
const IO_READS: Marker[] = [
  marker(
    'fs read',
    /(?<![.\w])(?:readFileSync|readdirSync|statSync|lstatSync|existsSync|readlinkSync|realpathSync|readFile|readdir)\s*\(|\bBun\.file\s*\(/g,
  ),
  marker('stdio', /\bprocess\.std(?:out|err|in)\b/g),
];
const IO_IMPORTS =
  /^(?:node:)?(?:fs|fs\/promises|child_process|net|http|https|dgram|tls|worker_threads)$|^bun:sqlite$|^drizzle-orm\/bun-sqlite/;
// a call of these opens an Effect: what is inside it runs as one
const EFFECT_OPENER = /\b(?:Effect|Layer|Stream|Schedule|Scope|Channel|Sink)\s*\.\s*(?!run)\w+\s*\(/g;

function effectRanges(code: string): [number, number][] {
  return [...code.matchAll(EFFECT_OPENER)].map((m) => {
    const open = m.index + m[0].length - 1;
    return [open, closeOf(code, open)];
  });
}

function sites(code: string, markers: Marker[]): { kind: string; at: number; text: string }[] {
  return markers.flatMap(({ kind, pattern }) =>
    [...code.matchAll(pattern)].map((m) => ({ kind, at: m.index, text: m[0].replace(/\s+/g, ' ') })),
  );
}

function ioOutsideEffect(root: string, file: string, feature: string): Found[] {
  const code = scrub(codeOf(root, file));
  const ranges = effectRanges(code);
  return sites(code, IO_WRITES)
    .filter(({ at }) => !ranges.some(([from, to]) => at > from && at < to))
    .map(({ kind, text }) => ({
      feature,
      rule: 'effect-io' as const,
      file,
      why: `${kind}: ${text.trim()} outside an Effect`,
    }));
}

// ---- features ----

interface Feature {
  app: string;
  name: string;
  dir: string;
  index: boolean;
  roleFiles: string[]; // repo-relative, the feature's own files (a target's folder inside it counts as the feature)
  utilsFiles: string[];
}

function filesUnder(root: string, dir: string): string[] {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(root, `${dir}/${e.name}`) : /\.tsx?$/.test(e.name) ? [`${dir}/${e.name}`] : [],
  );
}

export function featuresOf(root: string, app: string): Feature[] {
  const base = `apps/${app}/src/features`;
  if (!existsSync(join(root, base))) return [];
  return readdirSync(join(root, base), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map((e) => {
      const dir = `${base}/${e.name}`;
      const inside = readdirSync(join(root, dir), { withFileTypes: true });
      const homes = [
        dir,
        ...inside
          .filter((d) => d.isDirectory() && app === 'backend' && BACKEND_TARGETS.has(d.name))
          .map((d) => `${dir}/${d.name}`),
      ];
      const own = homes.flatMap((home) =>
        readdirSync(join(root, home), { withFileTypes: true }).flatMap((f) =>
          f.isFile() ? [`${home}/${f.name}`] : [],
        ),
      );
      return {
        app,
        name: e.name,
        dir,
        index: own.some((f) => /\/index\.tsx?$/.test(f)),
        roleFiles: own.filter((f) => /\.tsx?$/.test(f)),
        utilsFiles: homes.flatMap((home) => filesUnder(root, `${home}/utils`)),
      };
    });
}

const roleOf = (file: string): string => {
  const base = file.split('/').pop() ?? '';
  return /^index\.tsx?$/.test(base) ? 'index' : (/(?:^|\.)([a-z]+)\.ts$/.exec(base)?.[1] ?? '');
};
const pascal = (name: string): string =>
  name
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');

const SERVICE_CLASS = /\bclass\s+(\w+)\s+extends\s+Context\.Service\b/g;
const OTHER_CLASS = /\bclass\s+(\w+)(?:\s+extends\s+([\w.]+))?/g;
const TAGGED = /\bclass\s+(\w+)\s+extends\s+(?:Schema|Data)\.(?:Tagged\w*|ErrorClass)\b/g;

// ---- effect-feature, effect-errors and role-shape of the features ----

function classFile(root: string, f: Feature, file: string, role: string, suffix: string): Found[] {
  const out: Found[] = [];
  const code = codeOf(root, file);
  const base = { feature: f.name, file };
  const services = [...code.matchAll(SERVICE_CLASS)];
  const effect = (why: string): void => void out.push({ ...base, rule: 'effect-feature', why });
  const shape = (why: string): void => void out.push({ ...base, rule: 'role-shape', why });
  if (services.length === 0) effect('declares no Context.Service class');
  else if (!/\bstatic\s+layer\b/.test(code)) effect('its class has no static layer');
  if (role === 'repository' && !/\bDatabase\b/.test(code))
    effect('its repository does not use the shared Database service');
  if (INGRESS.has(role)) {
    const chains = scrub(code).match(/\.then\s*\(|\.catch\s*\(|\basync\b|\bawait\b/g) ?? [];
    if (chains.length > 0) effect(`${chains.length} promise chains, async functions or awaits around its services`);
  }
  if (role === 'service' || role === 'repository') {
    // an async function belongs inside the Effect that awaits it (Effect.tryPromise), not around the service's methods
    const plain = scrub(code);
    const ranges = effectRanges(plain);
    const loose = [...plain.matchAll(/\.then\s*\(|\basync\b|\bawait\b/g)].filter(
      (m) => !ranges.some(([from, to]) => m.index > from && m.index < to),
    );
    if (loose.length > 0) effect(`${loose.length} async functions, awaits or promise chains outside an Effect`);
  }
  if (services.length > 1)
    shape(`${services.length} classes (${services.map((m) => m[1]).join(', ')}); a role file holds one`);
  const others = [...code.matchAll(OTHER_CLASS)].filter((m) => !services.some((s) => s[1] === m[1]));
  for (const m of services.length > 0 ? others : [])
    shape(`class ${m[1]} sits in a ${role} file; it holds only its Context.Service class`);
  for (const m of services) {
    const name = m[1] ?? '';
    const tag = new RegExp(
      `class\\s+${name}\\s+extends\\s+Context\\.Service(?:<[^()]*>)?\\(\\)\\(\\s*(['"\`])([^'"\`]+)\\1`,
    ).exec(code)?.[2];
    if (!name.startsWith(pascal(f.name)) || !name.endsWith(suffix))
      shape(`class ${name} is not named <${pascal(f.name)}><Side?>${suffix}`);
    if (tag !== `agentlab/${f.name}/${name}`)
      shape(`${name}'s tag is ${tag ?? 'missing'}, not agentlab/${f.name}/${name}`);
    if (
      !/\bstatic\s+(?:readonly\s+)?make\b|\)\(\s*['"`][^'"`]+['"`]\s*,\s*\{\s*make\b/.test(
        code.slice(m.index, m.index + 600),
      )
    )
      shape(`${name} has no static make`);
  }
  for (const m of code.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?function\s+(\w+)/gm))
    shape(`exports the free function ${m[1]}`);
  for (const m of code.matchAll(
    /^export\s+(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|\w+\s*=>)/gm,
  ))
    shape(`exports the free function ${m[1]}`);
  if (role === 'repository' || INGRESS.has(role)) out.push(...importsBelow(code, file, f.name, role));
  if (role === 'service' || role === 'repository') out.push(...thrown(code, file, f.name));
  return out;
}

// a repository holds queries and a controller reaches only its service: what each may not import
function importsBelow(code: string, file: string, feature: string, role: string): Found[] {
  const found: string[] = [];
  for (const { path } of transpilers.ts.scanImports(code)) {
    const own = /^\.\/([\w.-]+)\.ts$/.exec(path)?.[1] ?? '';
    const ownRole = /(?:^|\.)([a-z]+)$/.exec(own)?.[1] ?? '';
    if (role === 'repository') {
      const rule =
        ['service', 'controller', 'jobs', 'machine'].includes(ownRole) || /^@agentlab\/t3$|^xstate$/.test(path);
      if (rule) found.push(`its repository imports ${path}; it holds queries and transactions, no rules`);
    } else if (
      ownRole === 'repository' ||
      ownRole === 'schema' ||
      /^drizzle-orm|^bun:sqlite$|^@\/core\/database\.ts$/.test(path)
    ) {
      found.push(`its ${role} imports ${path}; it goes through the service`);
    }
  }
  return found.map((why) => ({ feature, rule: 'role-shape' as const, file, why }));
}

// a feature's services and repositories fail with tagged errors
function thrown(code: string, file: string, feature: string): Found[] {
  const hits = [
    ...scrub(code).matchAll(
      /\bthrow\b[^;\n]*|\bnew\s+Error\s*\(|\bPromise\.reject\s*\(|\bclass\s+\w+\s+extends\s+(?:Error|\w+Error)\b/g,
    ),
  ];
  return hits.map((m) => ({
    feature,
    rule: 'effect-errors' as const,
    file,
    why: `${code
      .slice(m.index, m.index + m[0].length)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)} (a feature fails with a tagged error)`,
  }));
}

function utilsFile(root: string, file: string, feature: string): Found[] {
  const code = codeOf(root, file);
  const kinds = new Set(sites(scrub(code), [...IO_WRITES, ...IO_READS]).map((s) => s.kind));
  for (const { path } of transpilers.ts.scanImports(code)) if (IO_IMPORTS.test(path)) kinds.add(`imports ${path}`);
  return kinds.size === 0
    ? []
    : [
        {
          feature,
          rule: 'role-shape' as const,
          file,
          why: `a utils file is pure, and this one does I/O (${[...kinds].join(', ')})`,
        },
      ];
}

// Features that only build text from what they are given (the utils files are pure): they need no service.
const TEXT_ONLY: ReadonlySet<string> = new Set(['briefs']);

function featureShape(root: string, f: Feature): Found[] {
  const out: Found[] = [];
  const own = f.roleFiles.filter((file) => roleOf(file) !== 'index');
  const classRoles = own.filter((file) => roleOf(file) in CLASS_ROLES);
  if (!own.some((file) => roleOf(file) === 'service') && !TEXT_ONLY.has(f.name))
    out.push({ feature: f.name, rule: 'effect-feature', file: f.dir, why: 'the feature has no service' });
  for (const file of own) {
    const role = roleOf(file);
    const name = file.split('/').pop() ?? '';
    if (role === 'layer')
      out.push({ feature: f.name, rule: 'role-shape', file, why: 'no layer.ts: index.ts exports the merged layer' });
    else if (!(role in CLASS_ROLES) && !OTHER_ROLES.has(role))
      out.push({
        feature: f.name,
        rule: 'role-shape',
        file,
        why: `${name} is no role; name it <role>.ts or <qualifier>.<role>.ts, or put it in utils/`,
      });
    else if (!ROLE_FILE.test(name))
      out.push({ feature: f.name, rule: 'role-shape', file, why: `${name} has more than one qualifier` });
  }
  for (const file of classRoles) out.push(...classFile(root, f, file, roleOf(file), CLASS_ROLES[roleOf(file)] ?? ''));
  const indexFile = f.roleFiles.find((file) => roleOf(file) === 'index');
  // a command is not exported by the index (main.ts and the commands import it by path)
  if (classRoles.some((file) => roleOf(file) !== 'command') && indexFile) {
    const exported = transpilers.ts.scan(codeOf(root, indexFile)).exports;
    if (!exported.some((name) => name.endsWith('Layer')))
      out.push({
        feature: f.name,
        rule: 'role-shape',
        file: indexFile,
        why: `index.ts exports no ${pascal(f.name)}Layer (the merged layer)`,
      });
  }
  if (!indexFile && own.some((file) => roleOf(file) !== 'command'))
    out.push({ feature: f.name, rule: 'role-shape', file: f.dir, why: 'the feature has no index.ts' });
  for (const file of own.filter((x) => roleOf(x) === 'errors')) out.push(...errorsFile(root, f, file));
  for (const file of own.filter((x) => roleOf(x) === 'schema')) out.push(...schemaFile(root, f, file));
  for (const file of own) {
    if (
      ![
        'service',
        'repository',
        'controller',
        'command',
        'jobs',
        'client',
        'mcp',
        'cli',
        'machine',
        'page',
        'checks',
      ].includes(roleOf(file))
    )
      continue;
    for (const m of codeOf(root, file).matchAll(TAGGED))
      out.push({ feature: f.name, rule: 'role-shape', file, why: `the error ${m[1]} is declared outside errors.ts` });
  }
  for (const file of f.utilsFiles) out.push(...utilsFile(root, file, f.name));
  return out;
}

// errors.ts holds this feature's tagged errors and nothing else
function errorsFile(root: string, f: Feature, file: string): Found[] {
  const code = codeOf(root, file);
  const errors = new Set([...code.matchAll(TAGGED)].map((m) => m[1] ?? ''));
  const rest = transpilers.ts.scan(code).exports.filter((name) => !errors.has(name));
  const found: Found[] = rest.map((name) => ({
    feature: f.name,
    rule: 'role-shape',
    file,
    why: `errors.ts exports ${name}, which is no tagged error`,
  }));
  for (const m of code.matchAll(/\bclass\s+(\w+)\s+extends\s+(?:Error|\w+Error)\b/g))
    found.push({
      feature: f.name,
      rule: 'effect-errors',
      file,
      why: `${m[1]} extends Error; an error is a Schema.TaggedError`,
    });
  return found;
}

// schema.ts holds only the tables its feature owns, as tables
function schemaFile(root: string, f: Feature, file: string): Found[] {
  const code = codeOf(root, file);
  const found: Found[] = [];
  for (const m of code.matchAll(/^export\s+(?:async\s+)?function\s+(\w+)|\bclass\s+(\w+)|\bEffect\./gm))
    found.push({
      feature: f.name,
      rule: 'role-shape',
      file,
      why: `schema.ts holds tables, and this has ${m[1] ?? m[2] ?? 'Effect code'}`,
    });
  return found;
}

// a table is declared once, in a schema file of the feature that owns it; an error once, in one errors.ts
function ownedOnce(root: string, features: Feature[], coreFiles: string[]): Found[] {
  const found: Found[] = [];
  const tables = new Map<string, string>();
  const errors = new Map<string, string>();
  const schemaFiles = [
    ...features.flatMap((f) =>
      f.roleFiles.filter((file) => roleOf(file) === 'schema').map((file) => ({ f: f.name, file })),
    ),
    ...coreFiles.filter((file) => file.endsWith('.schema.ts')).map((file) => ({ f: '(core)', file })),
  ];
  for (const { f, file } of schemaFiles)
    for (const m of codeOf(root, file).matchAll(/sqliteTable\(\s*['"]([\w]+)['"]/g)) {
      const name = m[1] ?? '';
      const first = tables.get(name);
      if (first)
        found.push({ feature: f, rule: 'role-shape', file, why: `table ${name} is also declared in ${first}` });
      else tables.set(name, file);
    }
  const declared = new Set(schemaFiles.map((s) => s.file));
  for (const f of features)
    for (const file of f.roleFiles) {
      if (declared.has(file) || roleOf(file) === 'index') continue;
      if (codeOf(root, file).includes('sqliteTable('))
        found.push({ feature: f.name, rule: 'role-shape', file, why: 'declares a table outside a schema file' });
    }
  for (const f of features)
    for (const file of f.roleFiles.filter((x) => roleOf(x) === 'errors'))
      for (const m of codeOf(root, file).matchAll(TAGGED)) {
        const name = m[1] ?? '';
        const first = errors.get(name);
        if (first)
          found.push({ feature: f.name, rule: 'role-shape', file, why: `error ${name} is also declared in ${first}` });
        else errors.set(name, file);
      }
  return found;
}

// core/<concern>.ts is a class with a static layer (the shared infrastructure); core/utils holds pure helpers
function coreFile(root: string, file: string): Found[] {
  const rel = file.split('/src/core/')[1] ?? '';
  if (rel.startsWith('migrate/') || /(?:^|\.)schema\.ts$|^errors\.ts$/.test(rel)) return [];
  const code = codeOf(root, file);
  const base = { feature: '(core)', file };
  if (rel.startsWith('utils/')) return utilsFile(root, file, '(core)');
  if (!/\bclass\s+\w+\s+extends\s+Context\.Service\b/.test(code) || !/\bstatic\s+layer\b/.test(code))
    return [
      { ...base, rule: 'effect-feature', why: 'shared infrastructure is a Context.Service class with a static layer' },
    ];
  return [];
}

// ---- entry ----

const featureOfFile = (file: string): string =>
  /^apps\/[\w-]+\/src\/features\/([\w-]+)\//.exec(file)?.[1] ??
  (file.includes('/src/core/') ? '(core)' : '(outside features)');

export function effectRules(root: string): Violation[] {
  const out: Violation[] = [];
  const placed = (place: string, found: Found[]): void => void out.push(...found.map((f) => ({ place, ...f })));
  for (const place of [...CODE_APPS.map((app) => `apps/${app}`), ...IO_PACKAGES]) {
    for (const file of filesUnder(root, `${place}/src`))
      placed(place, ioOutsideEffect(root, file, featureOfFile(file)));
  }
  for (const app of CODE_APPS) {
    const features = featuresOf(root, app);
    const place = `apps/${app}`;
    for (const f of features) placed(place, featureShape(root, f));
    const core = filesUnder(root, `${place}/src/core`);
    for (const file of core) placed(place, coreFile(root, file));
    if (app === 'backend') placed(place, ownedOnce(root, features, core));
  }
  return out;
}
