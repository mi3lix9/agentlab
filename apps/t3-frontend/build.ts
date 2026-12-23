// Builds T3's web app with the Agentlab overlay: T3 at a tag, the overlay's files copied in, the patches applied, then
// T3's own toolchain (pnpm, Vite+) in a pinned node image, so the host needs nothing but git and docker.
// Usage: bun apps/t3-frontend/build.ts --tag v0.1.17 --out <dir>   (a build; prints the path and a content hash)
//        bun apps/t3-frontend/build.ts --tag v0.1.17 --check       (only applies the patches to the tag)
// Options: --cache <dir> (default ~/.cache/agentlab/t3-frontend), --repo <url or path> (default T3's GitHub).
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const HERE = import.meta.dir;
const OVERLAY = join(HERE, 'overlay');
const PATCHES = join(HERE, 'patches');
const T3_REPO = 'https://github.com/pingdotgg/t3code';
// the build's memory, so a build can't starve the rest of the host
const BUILD_MEMORY = '8g';

const fail = (why: string): never => {
  throw new Error(why);
};

function run(command: string, args: string[], cwd?: string): { ok: boolean; out: string } {
  const result = Bun.spawnSync([command, ...args], { ...(cwd ? { cwd } : {}), stdout: 'pipe', stderr: 'pipe' });
  return { ok: result.exitCode === 0, out: `${result.stdout.toString()}${result.stderr.toString()}`.trim() };
}

function runShown(command: string, args: string[], cwd?: string): void {
  const result = Bun.spawnSync([command, ...args], { ...(cwd ? { cwd } : {}), stdout: 'inherit', stderr: 'inherit' });
  if (result.exitCode !== 0) fail(`${command} ${args.slice(0, 3).join(' ')} failed (exit ${result.exitCode})`);
}

// Every file under `dir` (relative, sorted): the overlay and the build's output are hashed by their files.
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string): void => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const path = join(abs, entry.name);
      if (entry.isDirectory()) walk(path);
      else out.push(relative(dir, path).split('\\').join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

function hashFiles(entries: { name: string; path: string }[]): string {
  const hash = createHash('sha256');
  for (const { name, path } of entries) hash.update(`${name}\0`).update(readFileSync(path)).update('\0');
  return hash.digest('hex');
}

/** What a build is keyed by besides the tag: the overlay's files and the patches. */
export function overlayHash(): string {
  const overlay = filesUnder(OVERLAY).map((name) => ({ name: `overlay/${name}`, path: join(OVERLAY, name) }));
  const patches = patchFiles().map((name) => ({ name: `patches/${name}`, path: join(PATCHES, name) }));
  return hashFiles([...overlay, ...patches]);
}

function patchFiles(): string[] {
  return readdirSync(PATCHES)
    .filter((f) => f.endsWith('.patch'))
    .sort();
}

// A checkout of the tag in the cache: shallow, fetched once, put back to the tag's files (installed packages kept).
function checkout(cache: string, tag: string, repo: string): string {
  const work = join(cache, 'work', tag);
  if (existsSync(join(work, '.git'))) {
    runShown('git', ['reset', '--hard', '-q'], work);
    runShown('git', ['clean', '-fdq'], work);
    return work;
  }
  mkdirSync(join(cache, 'work'), { recursive: true });
  runShown('git', ['-c', 'advice.detachedHead=false', 'clone', '--depth', '1', '--branch', tag, '--quiet', repo, work]);
  return work;
}

// The patches, in order, each by git apply; the first that does not apply is named with its hunk (git's own words).
function applyPatches(work: string): void {
  for (const name of patchFiles()) {
    const patch = join(PATCHES, name);
    const result = run('git', ['apply', '--whitespace=nowarn', patch], work);
    if (!result.ok) fail(`patch ${name} does not apply to this T3 tag:\n${result.out}`);
    console.log(`patch ${name} applied`);
  }
}

function copyOverlay(work: string): void {
  cpSync(OVERLAY, work, { recursive: true });
}

const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;

// T3 pins its node and pnpm in its root package.json: the image and the package manager are those.
function toolchain(work: string): { node: string; pnpm: string } {
  const pkg = readJson(join(work, 'package.json'));
  const node = (pkg['engines'] as { node?: string } | undefined)?.node ?? fail('T3 pins no node in package.json');
  const manager = typeof pkg['packageManager'] === 'string' ? pkg['packageManager'] : '';
  const pnpm = manager.startsWith('pnpm@') ? manager.slice('pnpm@'.length) : fail(`T3's packageManager is ${manager}`);
  return { node, pnpm };
}

function buildInDocker(cache: string, work: string, tag: string): string {
  const { node, pnpm } = toolchain(work);
  const rel = relative(cache, work);
  const script = [
    'set -e',
    'mkdir -p "$HOME" /tmp/pnpm-tool',
    `npm install --silent --prefix /tmp/pnpm-tool pnpm@${pnpm}`,
    'export PATH=/tmp/pnpm-tool/node_modules/.bin:$PATH',
    `cd /cache/${rel}`,
    // no lifecycle scripts: the repo's `prepare` is git hooks (no git in the image), and a web build needs none
    'pnpm install --frozen-lockfile --ignore-scripts --filter "@t3tools/web..."',
    'cd apps/web',
    // vp itself, not pnpm exec: pnpm would run the install again first (and its prepare)
    './node_modules/.bin/vp build',
  ].join('\n');
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  runShown('docker', [
    'run',
    '--rm',
    '--memory',
    BUILD_MEMORY,
    '--memory-swap',
    BUILD_MEMORY,
    '--user',
    `${uid}:${gid}`,
    '-e',
    'HOME=/tmp/home',
    '-e',
    'CI=1',
    // the tag's version: without git in the image, the web app would report its manifest's
    '-e',
    `APP_VERSION=${tag.replace(/^v/, '')}`,
    // nobody reads the source maps of this build, which are half its size
    '-e',
    'T3CODE_WEB_SOURCEMAP=0',
    '-e',
    `NODE_OPTIONS=--max-old-space-size=${Number.parseInt(BUILD_MEMORY, 10) * 700}`,
    '-v',
    `${cache}:/cache`,
    `node:${node}-bookworm-slim`,
    'sh',
    '-c',
    script,
  ]);
  const dist = join(work, 'apps', 'web', 'dist');
  if (!existsSync(join(dist, 'index.html'))) fail(`the build left no ${dist}/index.html`);
  return dist;
}

const COMPRESSED = /\.(?:js|mjs|css|html|json|svg|wasm|webmanifest|txt)$/;
const COMPRESS_OVER = 1024; // bytes
const COMPRESS_AT_ONCE = 8;
const BROTLI_QUALITY = 9; // the highest takes ten times as long for a few percent

// The files as the server sends them (<file>.gz and <file>.br), made once here: the desktop reads each one at every start.
async function compress(dir: string): Promise<void> {
  const files = filesUnder(dir).filter((name) => COMPRESSED.test(name));
  const one = async (name: string): Promise<void> => {
    const path = join(dir, name);
    const body = readFileSync(path);
    if (body.length <= COMPRESS_OVER) return;
    const [gz, br] = await Promise.all([
      promisify(gzip)(body, { level: 9 }),
      promisify(brotliCompress)(body, { params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY } }),
    ]);
    writeFileSync(`${path}.gz`, gz);
    writeFileSync(`${path}.br`, br);
  };
  while (files.length) await Promise.all(files.splice(0, COMPRESS_AT_ONCE).map(one));
}

// One build at a time on the host: a lock folder with the owner's pid; a dead owner's lock is taken over.
async function withLock<T>(cache: string, body: () => Promise<T>): Promise<T> {
  const lock = join(cache, 'lock');
  mkdirSync(cache, { recursive: true });
  try {
    mkdirSync(lock);
  } catch {
    const pid = Number(readFileSync(join(lock, 'pid'), 'utf8'));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) fail(`another build is running (pid ${pid}); builds run one at a time`);
    rmSync(lock, { recursive: true });
    mkdirSync(lock);
  }
  writeFileSync(join(lock, 'pid'), String(process.pid));
  try {
    return await body();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      tag: { type: 'string' },
      out: { type: 'string' },
      check: { type: 'boolean', default: false },
      cache: { type: 'string', default: join(homedir(), '.cache', 'agentlab', 't3-frontend') },
      repo: { type: 'string', default: T3_REPO },
    },
  });
  const tag = values.tag ?? fail('--tag <t3 release tag> is required');
  const cache = resolve(values.cache);
  const repo = values.repo;
  if (!values.check && !values.out) fail('--out <dir> is required (or --check)');

  await withLock(cache, async () => {
    if (values.check) {
      const work = checkout(cache, tag, repo);
      applyPatches(work);
      runShown('git', ['reset', '--hard', '-q'], work);
      console.log(`the patches apply to ${tag}`);
      return;
    }
    const key = `${tag}-${overlayHash().slice(0, 16)}`;
    const built = join(cache, 'builds', key);
    if (existsSync(join(built, 'index.html'))) {
      console.log(`cache hit: ${key}`);
    } else {
      const work = checkout(cache, tag, repo);
      copyOverlay(work);
      applyPatches(work);
      const dist = buildInDocker(cache, work, tag);
      await compress(dist);
      rmSync(built, { recursive: true, force: true });
      mkdirSync(join(cache, 'builds'), { recursive: true });
      cpSync(dist, built, { recursive: true });
    }
    const out = resolve(values.out ?? fail('--out'));
    rmSync(out, { recursive: true, force: true });
    cpSync(built, out, { recursive: true });
    const files = filesUnder(out).filter((f) => statSync(join(out, f)).isFile());
    console.log(`out: ${out}`);
    console.log(`hash: ${hashFiles(files.map((name) => ({ name, path: join(out, name) })))}`);
  });
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
