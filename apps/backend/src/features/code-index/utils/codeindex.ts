// The code index, on in every agent unless its owner turns it off (a switch on the hub's Sign-ins page):
// codebase-memory-mcp, baked into the image (agentctl installs the host agent's), serves a graph of the agent's T3 project
// repositories over MCP, so the model asks where-is and who-calls questions instead of reading files to find out. This
// module owns the switch: the setting, the `codebase-memory` server in Claude Code and Codex, and the notes that tell
// the model to use it. Indexing is codeindex-job.ts.
import { readSettings, writeSetting } from '@/features/agent-settings/index.ts';
import type { Ctx } from '@/core/agent-ctx.ts';
import { readText } from '@agentlab/platform/files';
import { pathExists, statOf, writeText } from '@/core/files.ts';
import { shQuote } from '@/core/shell.ts';

export const NAME = 'codebase-memory';
export const PROGRAM = 'codebase-memory-mcp';
const OLD_NAMES = ['repowise']; // the code index's server before: removed from both CLIs
// Its smallest set of tools (8, where all 17 take ~5k tokens of definitions); Codex gets only the four that answer
// where-is, who-calls, a symbol's source and a file's outline (~1.4k tokens). Claude Code loads a tool's definition when
// it is used.
export const ARGS = ['--tool-profile=scout'];
export const CODEX_TOOLS = ['search_graph', 'trace_path', 'get_code_snippet', 'get_file_outline'];
// Only our job builds an index (codeindex-job.ts, under its memory ceiling): no build when a chat starts, no watcher
// rebuilding in a chat's daemon, and no graph UI port.
const CONFIG: Record<string, string> = {
  auto_index: 'false',
  auto_watch: 'false',
  watcher_enabled: 'false',
  ui_enabled: 'false',
};
const CODEX_BEGIN = '# BEGIN agent-code-index (managed by the Accounts page; edits are overwritten)';
// our block, and any table of the server left after `codex mcp` rewrote the file without our markers
const CODEX_OURS = [
  /\n?# BEGIN agent-code-index[\s\S]*?# END agent-code-index\n?/g,
  ...[NAME, ...OLD_NAMES].map(
    (name) => new RegExp(String.raw`^\[mcp_servers\.${name}(\.[^\]]+)?\]\n(?:(?![\[#])[^\n]*\n?)*`, 'gm'),
  ),
];

// Where its indexes and settings live, outside every repository: the agent's home, or for the host agent a folder root
// owns all the way up (codebase-memory-mcp refuses one under a folder another person owns).
export function cacheDir(ctx: Ctx): string {
  return ctx.env.codeIndexCache;
}

// What the server and the index builds run with: the same indexes, and quiet.
export function serverEnv(ctx: Ctx): Record<string, string> {
  return { CBM_CACHE_DIR: cacheDir(ctx), CBM_LOG_LEVEL: 'warn' };
}

// Its name for a repository: the path without its leading slash, each slash a dash (/workspace/shop: workspace-shop).
export function projectName(repo: string): string {
  return repo.replace(/^\/+/, '').replaceAll('/', '-');
}

// On unless the owner turned it off.
export function on(ctx: Ctx): boolean {
  return readSettings(ctx.paths.settings)['code_index'] !== false;
}

// Whether it is there to run (the host agent's comes with agentctl's setup, and may not have installed yet).
export function installed(ctx: Ctx): boolean {
  return pathExists(ctx.env.codebaseMemory);
}

const versions = new Map<string, string | null>(); // the binary's path, size and time -> what --version printed

// What `codebase-memory-mcp --version` prints (its version number), or null when it is missing or does not start;
// asked again only once the binary changes.
export async function version(ctx: Ctx): Promise<string | null> {
  let key;
  try {
    const s = statOf(ctx.env.codebaseMemory);
    key = `${ctx.env.codebaseMemory}\0${s.size}\0${s.mtimeMs}`;
  } catch {
    return null;
  }
  const known = versions.get(key);
  if (known !== undefined) return known;
  const r = await ctx.sh.exec([ctx.env.codebaseMemory, '--version'], { timeoutMs: 60_000 });
  const out = r.stdout.trim();
  const found = r.code === 0 ? (/\d+\.\d+\.\d+\S*/.exec(out)?.[0] ?? out) : null;
  versions.set(key, found);
  return found;
}

// For tests: forgets what --version printed.
export function forgetVersions(): void {
  versions.clear();
}

// Why it can't run here (missing, or does not start), or ''.
export async function problem(ctx: Ctx): Promise<string> {
  const it = `the code index (${PROGRAM})`;
  if (!installed(ctx)) return `${it} is not installed at ${ctx.env.codebaseMemory}`;
  return (await version(ctx)) === null ? `${it} at ${ctx.env.codebaseMemory} does not start` : '';
}

// Its settings for this home (kept with its indexes); '' or what went wrong.
export async function configure(ctx: Ctx): Promise<string> {
  for (const [key, value] of Object.entries(CONFIG)) {
    const r = await ctx.sh.exec([ctx.env.codebaseMemory, 'config', 'set', key, value], {
      env: { ...process.env, ...serverEnv(ctx) },
      timeoutMs: 60_000,
    });
    if (r.code) return `${PROGRAM} config set ${key} failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`;
  }
  return '';
}

// Adds or removes the `codebase-memory` server in Claude Code and Codex, never one whose binary is missing or does
// not start; '' or what went wrong.
export async function register(ctx: Ctx, want: boolean): Promise<string> {
  const why = want ? (await problem(ctx)) || (await configure(ctx)) : '';
  const serve = want && !why;
  writeCodex(ctx, serve);
  for (const name of [NAME, ...OLD_NAMES]) await ctx.sh.run(`claude mcp remove ${name} -s user`);
  if (want && !serve) return `The code index waits: ${why}`;
  if (!serve) return '';
  const server = { type: 'stdio', command: ctx.env.codebaseMemory, args: ARGS, env: serverEnv(ctx) };
  const r = await ctx.sh.run(`claude mcp add-json ${NAME} ${shQuote(JSON.stringify(server))} -s user`);
  return r.code ? `Claude Code did not take the code index: ${r.out.slice(0, 200)}` : '';
}

// Saves the setting, registers or removes the server, and rewrites the agent's notes; '' or what went wrong. The index
// job looks at the setting itself, so turning it off also stops the indexing (the indexes stay on disk).
export async function turn(ctx: Ctx, want: boolean): Promise<string> {
  writeSetting(ctx.paths.settings, 'code_index', want);
  const why = await register(ctx, want);
  if (why) return why;
  const notes = await ctx.sh.run(`agent-config notes ${shQuote(ctx.env.agentId)}`);
  return notes.code ? `The agent notes were not updated: ${notes.out.slice(0, 200)}` : '';
}

// At start: both CLIs serve it exactly while it is on (on by default, so every agent gets it).
export async function follow(ctx: Ctx): Promise<void> {
  const why = await register(ctx, on(ctx));
  if (why) ctx.log.warn(why);
}

// A check that registers or removes the server again once the program appears, goes or stops starting (the host
// agent's is installed by agentctl, maybe after its Accounts app started); the index loop runs it every minute.
export function followInstalled(ctx: Ctx): () => Promise<void> {
  let had: string | undefined;
  return async () => {
    const now = await problem(ctx);
    had ??= now;
    if (now === had) return;
    had = now;
    const why = await register(ctx, on(ctx));
    if (why) ctx.log.warn(why);
  };
}

export function writeCodex(ctx: Ctx, want: boolean): void {
  if (!want && !pathExists(ctx.paths.codexConfig)) return;
  let text = readText(ctx.paths.codexConfig) ?? '';
  for (const ours of CODEX_OURS) text = text.replace(ours, '\n');
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  if (want) {
    const env = Object.entries(serverEnv(ctx)).map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
    const block = [
      CODEX_BEGIN,
      `[mcp_servers.${NAME}]`,
      `command = ${JSON.stringify(ctx.env.codebaseMemory)}`,
      `args = ${JSON.stringify(ARGS)}`,
      `env = { ${env.join(', ')} }`,
      `enabled_tools = ${JSON.stringify(CODEX_TOOLS)}`,
      'startup_timeout_sec = 30',
      '# END agent-code-index',
    ];
    text = (text ? `${text}\n\n` : '') + block.join('\n');
  }
  Bun.TOML.parse(text); // never write a config Codex can't read
  writeText(ctx.paths.codexConfig, `${text}\n`);
}
