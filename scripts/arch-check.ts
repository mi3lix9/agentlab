// The target layout (owner decision "One backend"): apps/web, apps/backend, apps/agentctl and apps/local, every backend
// feature once in apps/backend/src/features, shared code in src/core and one thin entry per deploy target in src/entry.
// It prints every violation by app and feature and fails on any.
// Usage: bun scripts/arch-check.ts [root]
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';
import { aliasesOf, aliasTarget } from '../packages/platform/src/imports.ts';
import { effectRules } from './arch-effect.ts';
import { BACKEND_TARGETS } from './lint/agentlab-plugin.ts';

export type Rule =
  | 'extra-app'
  | 'loose-file'
  | 'unmerged'
  | 'effect-io'
  | 'effect-feature'
  | 'effect-errors'
  | 'role-shape'
  | 'console'
  | 'raw-post'
  | 'send-audience'
  | 'place-pick'
  | 'review-service'
  | 'chat-state'
  | 'prompt-text'
  | 'entry-import'
  | 'entry-folder'
  | 'layer-up'
  | 'run-effect'
  | 'deep-import'
  | 'relative-import';

export interface Violation {
  place: string; // the app (apps/<x>) or package the violation is in
  feature: string; // the feature folder, or what it is outside one
  rule: Rule;
  file: string;
  why: string;
}

const CLI_APPS = ['agentctl', 'local'];
const TARGET_APPS = ['web', 'backend', ...CLI_APPS];
const FOLDERS: Record<string, string[]> = {
  web: ['app', 'features', 'shared'],
  backend: ['features', 'core', 'entry'],
  cli: ['features', 'core'], // and main.ts
};

// The features each deploy target's entry composes: what its container or program serves, nothing else.
const words = (list: string): string[] => list.split(' ');
export const ENTRIES: Record<string, string[]> = {
  hub: words(
    'people display secrets agents companions channels chats pairing routing-rules inbox push alerts overview jobs stacks storage cleanup deploys computers t3-frontend',
  ),
  docket: words('people boards issues comments files linear agent-link runs mentions companions inbox docket-mcp'),
  accounts: words(
    'agent-settings agents sign-ins models connectors code-index workspace pairing chats waits runs mentions reviews watches agent-link docket-mcp companions channels github keepalive qa-kits',
  ),
  companion: words('companions tasks cases posts outbox channels chats chat-state reviews github watches jobs briefs'),
  channels: words('channels'),
  gate: words('sessions pairing'),
  host: words(
    'alerts channels cleanup companions deps deploys events jobs secrets stacks storage t3-frontend throttle',
  ),
  't3-frontend': words('t3-frontend'),
  'agent-tools': words('agent-settings cleanup throttle toolbox watches channels companions review-guard'),
};

const CONSOLE = /\bconsole\.\w+/;
const RAW_POST = /\bchat\.(?:post|startThread|postMessage|noteOnly|upload)\(/g;
const RAW_POST_HEAD = /\bchat\.startThread\(/g;
// a message to a person goes through channels' send, which records it; only the chat apps' own feature posts raw, and the
// conversations feature opens a thread (a conversation's head) itself
// an Effect is run only by an entry (or a CLI's main.ts); a feature or core file runs none (the entry's Runner does)
const RUN_EFFECT =
  /\b(?:Effect|Runtime)\s*\.\s*run(?:Promise|Sync|Fork|SyncExit|PromiseExit|Callback)\b|\.\s*run(?:Promise|Sync|Fork|SyncExit|PromiseExit)\s*\(/;

// a feature or the core writes to the process's streams through platform/io/stdio, never directly
const STREAM_WRITE = /\bprocess\.std(?:out|err)\.write\b/;
// code that is backend by what it does: the backend apps and the two packages that serve them
const BACKEND_PACKAGES = ['packages/platform', 'packages/t3'];

// per extension: a .ts file's `<T>(v: T) =>` is JSX to the tsx loader, and the rest of the file then misparses
const transpilers = { ts: new Bun.Transpiler({ loader: 'ts' }), tsx: new Bun.Transpiler({ loader: 'tsx' }) };
const transpilerFor = (file: string): Bun.Transpiler => (file.endsWith('.tsx') ? transpilers.tsx : transpilers.ts);
const posix = (path: string): string => path.split(sep).join('/');

function sources(root: string, dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string): void => {
    for (const entry of readdirSync(abs)) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      const path = join(abs, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.tsx?$/.test(entry)) out.push(posix(relative(root, path)));
    }
  };
  if (existsSync(join(root, dir))) walk(join(root, dir));
  return out.sort();
}

const kindOf = (app: string): 'web' | 'backend' | 'cli' =>
  app === 'web' ? 'web' : CLI_APPS.includes(app) ? 'cli' : 'backend';

// the feature a path is in (apps/<a>/src/features/<f>/...) and the path inside it; an index is '' or index.ts(x)
function featureOf(rel: string): { app: string; feature: string; inner: string } | undefined {
  const m = /^apps\/([\w-]+)\/src\/features\/([\w-]+)(?:\/(.*))?$/.exec(rel);
  return m ? { app: m[1] ?? '', feature: m[2] ?? '', inner: m[3] ?? '' } : undefined;
}

// where a relative, @/ or # import points, as a repo-relative path
function targetOf(aliases: readonly [string, string][], file: string, spec: string): string | undefined {
  if (spec.startsWith('.')) return posix(normalize(join(dirname(file), spec)));
  return aliasTarget(aliases, file, spec);
}

function layout(app: string, rel: string, src: string): Violation | undefined {
  const first = rel.split('/')[0] ?? '';
  const kind = kindOf(app);
  const folders = FOLDERS[kind] ?? [];
  const ok = folders.includes(first) && rel.includes('/');
  const main = kind === 'cli' && rel === 'main.ts';
  if (ok || main) return undefined;
  const allowed = kind === 'cli' ? `${folders.join('/, ')}/ or main.ts` : `${folders.join('/, ')}/`;
  return {
    place: `apps/${app}`,
    feature: '(src root)',
    rule: 'loose-file',
    file: `${src}/${rel}`,
    why: `src holds only ${allowed}`,
  };
}

// a folder of one target's own code (features/<f>/<target>/), until the feature is merged for all of them
function unmergedFeatures(root: string, app: string): Violation[] {
  const out: Violation[] = [];
  const dir = `apps/${app}/src/features`;
  if (!existsSync(join(root, dir))) return out;
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const folder = `${dir}/${entry.name}`;
    for (const side of readdirSync(join(root, folder), { withFileTypes: true })) {
      if (side.isDirectory() && BACKEND_TARGETS.has(side.name))
        out.push({
          place: `apps/${app}`,
          feature: entry.name,
          rule: 'unmerged',
          file: `${folder}/${side.name}`,
          why: `the ${side.name} target's code sits beside the feature's; merge it into the feature`,
        });
    }
  }
  return out;
}

function consoleCalls(root: string, place: string, file: string): Violation[] {
  const text = readFileSync(join(root, file), 'utf8');
  const writesDirectly =
    /\/src\/(?:features|core)\//.test(file) || /^packages\/platform\/src\/(?!io\/stdio|log\/)/.test(file);
  const streams = writesDirectly && text.includes('process.std');
  if (!text.includes('console.') && !streams) return [];
  // the transpiler drops the comments, so a word in one is not a call
  const lines = transpilerFor(file).transformSync(text).split('\n');
  const feature = featureOf(file)?.feature ?? '(outside features)';
  return lines.flatMap((line) => {
    if (CONSOLE.test(line))
      return [
        { place, feature, rule: 'console' as const, file, why: `${line.trim()} (backend logs go through evlog)` },
      ];
    if (streams && STREAM_WRITE.test(line))
      return [
        { place, feature, rule: 'console' as const, file, why: `${line.trim()} (write through platform/io/stdio)` },
      ];
    return [];
  });
}

function rawPosts(file: string, root: string): Violation[] {
  const f = featureOf(file);
  if (!f || f.feature === 'channels') return [];
  const text = readFileSync(join(root, file), 'utf8');
  if (!/chat\.(?:post|startThread|postMessage|noteOnly|upload)\(/.test(text)) return [];
  const code = transpilerFor(file).transformSync(text);
  const opens = f.feature === 'conversations' ? (code.match(RAW_POST_HEAD)?.length ?? 0) : 0;
  const count = (code.match(RAW_POST)?.length ?? 0) - opens;
  if (count <= 0) return [];
  return [
    {
      place: 'apps/backend',
      feature: f.feature,
      rule: 'raw-post',
      file,
      why: `${count} raw chat.post calls; a message goes through channels' send, so it is recorded`,
    },
  ];
}

// Every message says who may read it. A `send({...})` object names its `audience` (or spreads an Aim, which carries it),
// and nothing casts a message into an Outgoing to get round the type.
const SEND_CALL = /(?<![\w$.])(?:send|note)\(\s*\{/g;
const SENDS_FROM_CHANNELS =
  /import\s*\{[^}]*\b(?:send|note|Outgoing|Aim|Note)\b[^}]*\}\s*from\s*'@\/features\/channels\//;
const OUTGOING_CAST = /\bas\s+(?:Outgoing|Aim|Note)\b/;

// The text between the braces of the object that opens at `open`, without what is nested in it or quoted in it.
function ownKeys(code: string, open: number): string {
  return scanObject(code, open).own;
}

// The own keys of the object that opens at `open`, and what each of its spreads starts with (`...(await a.aim(`).
function scanObject(code: string, open: number): { own: string; spreads: string[] } {
  let depth = 0;
  let own = '';
  const spreads: string[] = [];
  for (let i = open; i < code.length; i++) {
    const c = code[i] ?? '';
    if (c === "'" || c === '"' || c === '`') {
      const from = i;
      for (i++; i < code.length && code[i] !== c; i++) if (code[i] === '\\') i++;
      if (depth === 1 && i - from <= 12) own += code.slice(from, i + 1); // a short word (an audience) stays readable
      continue;
    }
    if (depth === 1 && code.startsWith('...', i)) spreads.push(code.slice(i, i + 80));
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') {
      depth--;
      if (depth === 0) return { own, spreads };
    } else if (depth === 1) own += c;
  }
  return { own, spreads };
}

function sendAudience(file: string, root: string): Violation[] {
  const f = featureOf(file);
  if (!f) return [];
  const text = readFileSync(join(root, file), 'utf8');
  if (!/\b(?:send|note)\(|\bas\s+(?:Outgoing|Aim|Note)\b/.test(text)) return [];
  if (!SENDS_FROM_CHANNELS.test(text)) return []; // another `send` (a stream's) is no message
  const code = transpilerFor(file).transformSync(text);
  // a spread carries an audience only when it is an Aim: what the resolver gives (aim, aimAt, ownerAim, progress) or a
  // variable of one; an object that also names its own channel is a hand-picked place (place-pick), whatever it spreads
  const bare = [...code.matchAll(SEND_CALL)].filter((m) => {
    const { own, spreads } = scanObject(code, m.index + m[0].length - 1);
    return !/\baudience\b/.test(own) && !(spreads.some((s) => AIM_SPREAD.test(s)) && !OWN_CHANNEL.test(own));
  });
  const casts = OUTGOING_CAST.test(text.replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, '$1')) ? 1 : 0;
  if (!bare.length && !casts) return [];
  return [
    {
      place: 'apps/backend',
      feature: f.feature,
      rule: 'send-audience',
      file,
      why: `${bare.length + casts} message${bare.length + casts === 1 ? '' : 's'} built without an audience (say 'owner', 'asker' or 'thread', or spread an Aim that has no channel of its own); no cast into an Outgoing`,
    },
  ];
}

// Where the owner's or a person's chat is, and the thread a message for them goes in, is picked by the channels and
// conversations features alone (conversations.aim, ownerAim; aimAt for a place a message already names); another feature
// asks them, it never picks a place of its own: no call that opens or reads the owner's chat, and no object that names a
// `channel` and an audience other than 'thread' (a hand-built owner or asker aim).
const PLACE_PICK = /(?<![\w$])(?:dmOwner|openDm|ownerSpot|slackOwnerDm|ownerDm)\(/g;
const OWN_CHANNEL = /(?:^|[\s,{])channel\s*(?::|,|$)/m;
const THREAD_AUDIENCE = /\baudience\s*:\s*["']thread["']/;
const AIM_SPREAD =
  /^\.\.\.\s*(?:\(\s*)?(?:await\s+)?(?:(?:[\w$]+\.)*(?:aim|aimAt|ownerAim|progress|where)\s*\(|[\w$.]+\s*(?:,|\}|$))/;

// The objects of `code` that name a channel and an audience that is not 'thread'.
function handPicked(code: string): number {
  if (!/\baudience\b/.test(code)) return 0;
  let count = 0;
  for (let i = code.indexOf('{'); i !== -1; i = code.indexOf('{', i + 1)) {
    const keys = ownKeys(code, i);
    if (/(?:^|[\s,{])audience\s*(?::|,|$)/m.test(keys) && OWN_CHANNEL.test(keys) && !THREAD_AUDIENCE.test(keys))
      count++;
  }
  return count;
}

function placePicks(file: string, root: string): Violation[] {
  const f = featureOf(file);
  if (!f || f.feature === 'channels' || f.feature === 'conversations') return [];
  const text = readFileSync(join(root, file), 'utf8');
  if (!/\b(?:dmOwner|openDm|ownerSpot|slackOwnerDm|ownerDm)\(|\baudience\b/.test(text)) return [];
  const code = transpilerFor(file).transformSync(text);
  const count = (code.match(PLACE_PICK)?.length ?? 0) + handPicked(code);
  if (!count) return [];
  return [
    {
      place: 'apps/backend',
      feature: f.feature,
      rule: 'place-pick',
      file,
      why: `${count} owner or asker chats picked here; ask conversations.aim(task, audience) for where it goes (aimAt for a place the message names)`,
    },
  ];
}

// A T3 chat is opened, settled and made active by one place alone. The companion's chats go through the chat-state
// manager, which ties each to the record that owns it and puts it in the state that record's phase says (the chats
// feature is its transport to the agent). The agent's own chats (a watch's, a mention's, a Docket run's) have their records
// in the agent's Accounts database, which the companion's manager does not reach: four files open and settle those, each
// when its own record starts or ends, and no other file does.
const T3_CHAT_CALL = /(?<![\w$])(?:t3|bridgeClient|chats)(?:\(\))?\s*\.\s*(?:settle|unsettle|start|startThread)\s*\(/g;
const T3_CHAT_IMPORT = /import\s*\{[^}]*\b(?:startThread|settle|unsettle)\b[^}]*\}\s*from\s*'@\/features\/chats\//;
const T3_CHAT_OWNERS = new Set(['chat-state', 'chats']);
export const AGENT_CHAT_OWNERS: ReadonlySet<string> = new Set([
  'watches/utils/check-chats.ts',
  'mentions/service.ts',
  'runs/utils/effects.ts',
  'qa-kits/service.ts',
]);

function t3Chats(file: string, root: string): Violation[] {
  const f = featureOf(file);
  if (!f || T3_CHAT_OWNERS.has(f.feature) || AGENT_CHAT_OWNERS.has(`${f.feature}/${f.inner}`)) return [];
  const text = readFileSync(join(root, file), 'utf8');
  if (!/(?:t3|bridgeClient|chats)(?:\(\))?\s*\.\s*(?:settle|unsettle|start|startThread)|\bstartThread\b/.test(text))
    return [];
  const code = transpilerFor(file).transformSync(text);
  const calls = code.match(T3_CHAT_CALL) ?? [];
  const imports = T3_CHAT_IMPORT.test(text) ? ['an import of the chats feature’s startThread, settle or unsettle'] : [];
  return [...calls.map((call) => `${call.trim()} ...)`), ...imports].map((what) => ({
    place: 'apps/backend',
    feature: f.feature,
    rule: 'chat-state' as const,
    file,
    why: `${what}: a T3 chat is opened, settled or made active only through chat-state (or the agent's four owners)`,
  }));
}

// What the agent and the triage model are told is composed in the briefs feature alone (utils/parts.ts, context.ts and
// kinds.ts): one fixed order of named parts, one context table. A message sent to either, or a *_NUDGE or *_PROMPT
// constant, holds no sentence of its own elsewhere. A sentence counts when it reaches such a message directly, through a
// variable or through a helper of the same file. Only the review prompts keep their own constants (their exact text is a
// hard constraint), named here one by one, so a new prompt constant of theirs is seen.
export const PROMPT_CONSTANTS: Readonly<Record<string, ReadonlySet<string>>> = {
  'reviews/utils/prompts.ts': new Set(['NUDGE', 'SLOT_NUDGE']),
};
const PROMPT_SINK =
  /(?<![\w$])(?:t3|bridgeClient|chats|chatState|tasks|cases)(?:\(\))?\s*\.\s*(?:send|triage|ask|start|startThread|open|followUp)\s*\(/g;
const PROMPT_CONSTANT = /\bconst\s+(\w*(?:NUDGE|PROMPT)\w*)\s*(?::[^=]+)?=/g;
const NOT_VARIABLES = new Set([
  'await',
  'new',
  'true',
  'false',
  'null',
  'undefined',
  'typeof',
  'void',
  'this',
  'async',
]);

// the string literals from `from` to where its call (or block) closes, or to where its statement ends (`closing`: false),
// outermost and nested alike, and the index it stopped at
function scan(code: string, from: number, closing: boolean): { literals: string[]; end: number } {
  const literals: string[] = [];
  let depth = closing ? 1 : 0;
  let i = from;
  for (; i < code.length; i++) {
    const c = code[i] ?? '';
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < code.length && code[j] !== c) j += code[j] === '\\' ? 2 : 1;
      literals.push(code.slice(i + 1, j));
      i = j;
    } else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) {
      depth--;
      if (depth < 0 || (closing && depth === 0)) break;
    } else if (c === ';' && depth === 0) break;
  }
  return { literals, end: i };
}

// a sentence of the companion's own: long, and with words in it
const isProse = (literal: string): boolean => {
  const words = literal.replace(/\$\{[^}]*\}/g, '');
  return words.length >= 30 && (words.match(/ /g)?.length ?? 0) >= 4;
};
const hasProse = (code: string, from: number, closing: boolean): boolean =>
  scan(code, from, closing).literals.some(isProse);

// the names a sink call's arguments use (variables and helpers), in the arguments and inside their `${...}`
function namesIn(code: string, from: number): Set<string> {
  const { literals, end } = scan(code, from, true);
  const names = new Set<string>();
  const words = (s: string) => {
    for (const w of s.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)(?!\s*:(?!:))/g)) names.add(w[1] ?? '');
  };
  words(code.slice(from, end).replace(/(["'`])(?:\\.|(?!\1).)*\1/gs, ' '));
  for (const lit of literals) for (const e of lit.matchAll(/\$\{([^}]*)\}/g)) words(e[1] ?? '');
  for (const n of NOT_VARIABLES) names.delete(n);
  return names;
}

// a sentence a statement or an expression is made of itself: in the expression, a concatenation, a template or an array
// (not one handed to a call, which is that call's business)
function ownProse(code: string, from: number): boolean {
  const open: string[] = [];
  for (let i = from; i < code.length; i++) {
    const c = code[i] ?? '';
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < code.length && code[j] !== c) j += code[j] === '\\' ? 2 : 1;
      if (open.every((o) => o === '[') && isProse(code.slice(i + 1, j))) return true;
      i = j;
    } else if ('([{'.includes(c)) open.push(c);
    else if (')]}'.includes(c)) {
      if (!open.length) break;
      open.pop();
    } else if (c === ';' && !open.length) break;
  }
  return false;
}

// does the name hold a sentence of its own in this file: a variable (declared or appended to), or what a helper function
// of the file returns
function holdsProse(code: string, name: string): boolean {
  const id = name.replace(/\$/g, '\\$');
  const variable = new RegExp(`(?<![\\w$.])(?:(?:const|let|var)\\s+)?${id}\\s*(?::[^=;(]+)?\\+?=(?!=|>)`, 'g');
  for (const m of code.matchAll(variable)) if (ownProse(code, m.index + m[0].length)) return true;
  const helper = new RegExp(
    `(?<![\\w$.])(?:function\\s+${id}\\s*\\(|(?:const|let)\\s+${id}\\s*=\\s*(?:async\\s*)?\\()`,
    'g',
  );
  for (const m of code.matchAll(helper)) {
    const params = scan(code, m.index + m[0].length, true).end;
    const rest = code.slice(params + 1);
    const arrow = /^\s*=>\s*(?!\{)/.exec(rest);
    if (arrow) {
      if (ownProse(code, params + 1 + arrow[0].length)) return true;
      continue;
    }
    const open = params + 1 + (/^\s*(?:=>\s*)?\{/.exec(rest)?.[0].length ?? 0);
    const end = scan(code, open, true).end;
    for (const r of code.slice(open, end).matchAll(/\breturn\b/g)) if (ownProse(code, open + r.index + 6)) return true;
  }
  return false;
}

function promptText(file: string, root: string): Violation[] {
  const f = featureOf(file);
  if (!f || f.feature === 'briefs') return [];
  const text = readFileSync(join(root, file), 'utf8');
  if (!/NUDGE|PROMPT|\.(?:send|triage|ask|start|startThread|open|followUp)\s*\(/.test(text)) return [];
  const code = transpilerFor(file).transformSync(text);
  const found: string[] = [];
  for (const m of code.matchAll(PROMPT_SINK)) {
    const from = m.index + m[0].length;
    const through = [...namesIn(code, from)].find((n) => holdsProse(code, n));
    if (hasProse(code, from, true)) found.push(`${m[0].trim()} ...)`);
    else if (through) found.push(`${m[0].trim()} ...) through ${through}`);
  }
  const owned = PROMPT_CONSTANTS[`${f.feature}/${f.inner}`];
  for (const m of code.matchAll(PROMPT_CONSTANT)) {
    if (owned?.has(m[1] ?? '')) continue;
    if (hasProse(code, m.index + m[0].length, false)) found.push(m[0].replace(/\s+/g, ' ').trim());
  }
  return found.map((what) => ({
    place: 'apps/backend',
    feature: f.feature,
    rule: 'prompt-text' as const,
    file,
    why: `${what}: what the agent or the triage model is told is composed in the briefs feature alone`,
  }));
}

// The reviews service is the only place a review is requested and a review's state is written: a review job is queued by
// queue.ts (request.ts asks it to; jobs.ts defines the jobs and run.ts handles them), a review's lifecycle state moves in
// lifecycle.ts alone (every other file asks for it), and the review's status is posted by the service only.
const QUEUES_REVIEWS = new Set(['queue.ts', 'jobs.ts', 'run.ts']);
const REVIEW_STATUS_POST = /\bchat\.update\(/;
const REVIEW_STATUS_WORDS = /\b(?:review_batch|ReviewEntry|ReviewBatch|statusNote|keepPosted)\b/;
const REVIEW_JOB = /\b(?:reviewJob|batchJob)\b/;
const REVIEW_STATE_WRITE = /\b(?:moveReview|resumedReview)\(|\be\.state\s*=[^=]/;
const REVIEW_ROW_WRITE = /\b(?:insert|update|delete)\(\s*reviews\b|\binto\(\s*reviews\b/;
// the task store saves the review rows the service hands it (what the service decided), and decides nothing
const SAVES_REVIEW_ROWS = 'apps/backend/src/features/tasks/repository.ts';

function reviewService(file: string, root: string): Violation[] {
  const f = featureOf(file);
  if (!f) return [];
  const inside = f.feature === 'reviews';
  const name = f.inner.split('/').at(-1) ?? '';
  const text = readFileSync(join(root, file), 'utf8');
  if (!/reviewJob|batchJob|addFlow|moveReview|resumedReview|e\.state|reviews\b|chat\.update/.test(text)) return [];
  const code = transpilerFor(file).transformSync(text);
  const found: string[] = [];
  const queues = !inside || !QUEUES_REVIEWS.has(name);
  const queued = /\bjobs\.enqueue\(|\baddFlow\(|\bimport\b[^;]*\b(?:reviewJob|batchJob)\b/;
  if (queues && REVIEW_JOB.test(code) && queued.test(code)) {
    found.push('queues a review job; a review is asked for through reviews.request');
  }
  const moves = !inside || (name !== 'lifecycle.ts' && name !== 'review.machine.ts');
  if (moves && REVIEW_STATE_WRITE.test(code)) {
    found.push('writes a review state; it moves through lifecycle transition');
  }
  if (!inside && file !== SAVES_REVIEW_ROWS && REVIEW_ROW_WRITE.test(code)) {
    found.push('writes the reviews table; only the reviews service does');
  }
  if (!inside && REVIEW_STATUS_POST.test(code) && REVIEW_STATUS_WORDS.test(code)) {
    found.push("posts a review's status; the reviews service posts it, from its one view");
  }
  return found.map((why) => ({
    place: 'apps/backend',
    feature: f.feature,
    rule: 'review-service' as const,
    file,
    why,
  }));
}

// An entry is one file per target and nothing beside it: its glue belongs to the features it composes (or to core).
function entryFolder(file: string): Violation[] {
  const m = /^apps\/backend\/src\/entry\/([\w-]+)\/(.+)$/.exec(file);
  if (!m) return [];
  const [, target = '', inner = ''] = m;
  if (target === 'agent-tools' && /^[\w-]+\.ts$/.test(inner)) return [];
  return [
    {
      place: 'apps/backend',
      feature: '(entry)',
      rule: 'entry-folder',
      file,
      why: `entry/${target}.ts is the whole target; the code in this folder belongs to a feature or core`,
    },
  ];
}

// Dependencies run down: an entry composes features, a feature stands on core and other features, core on nothing above.
function layerUp(root: string, aliases: readonly [string, string][], file: string): Violation[] {
  const area = /^apps\/backend\/src\/(features|core)\//.exec(file)?.[1];
  if (!area) return [];
  const out: Violation[] = [];
  for (const { path } of transpilerFor(file).scanImports(readFileSync(join(root, file), 'utf8'))) {
    const to = targetOf(aliases, file, path);
    if (!to) continue;
    const entry = /^apps\/backend\/src\/entry\/([\w-]+?)(?:\.ts|\/)/.exec(to)?.[1];
    const above = entry !== undefined || to.startsWith('apps/backend/src/features/');
    const base = { place: 'apps/backend', feature: featureOf(file)?.feature ?? '(core)', file };
    if (area === 'features' && entry !== undefined)
      out.push({ ...base, rule: 'layer-up', why: `imports ${path}; a feature never imports the entry layer` });
    if (area === 'core' && above)
      out.push({ ...base, rule: 'layer-up', why: `imports ${path}; core depends on nothing above it` });
  }
  return out;
}

// A feature or core file never runs an Effect itself: its handlers are Effects the entry's runtime (the Runner) runs.
function runsEffect(root: string, file: string): Violation[] {
  // core/runner.ts is that runner: the one place a handler's Effect becomes a Promise, over the runtime the entry gives it
  if (!/^apps\/backend\/src\/(?:features|core)\//.test(file) || file === 'apps/backend/src/core/runner.ts') return [];
  const text = readFileSync(join(root, file), 'utf8');
  if (!/\.?\s*run(?:Promise|Sync|Fork|Callback)/.test(text)) return [];
  const lines = transpilerFor(file).transformSync(text).split('\n');
  const feature = featureOf(file)?.feature ?? '(core)';
  return lines.flatMap((line) =>
    RUN_EFFECT.test(line)
      ? [
          {
            place: 'apps/backend',
            feature,
            rule: 'run-effect' as const,
            file,
            why: `${line.trim()} (only an entry runs an Effect)`,
          },
        ]
      : [],
  );
}

const MOCKED = /\b(?:mock\.module|vi\.mock|vi\.doMock|vi\.importActual)\(\s*['"](\.\.\/[^'"]*)['"]/g;

// Code imports through an alias (@/ in an app's src, #<name>/ in the root's package.json `imports`), never a path that
// climbs out of its folder.
function relativeImports(root: string, place: string, feature: string, file: string): Violation[] {
  const text = readFileSync(join(root, file), 'utf8');
  if (!text.includes('../')) return [];
  const climbed = transpilerFor(file)
    .scanImports(text)
    .map((i) => i.path)
    .filter((path) => path.startsWith('../'));
  const mocked = [...text.matchAll(MOCKED)].map((m) => m[1] ?? '');
  return [...climbed, ...mocked].map((path) => ({
    place,
    feature,
    rule: 'relative-import' as const,
    file,
    why: `imports ${path}; climbing imports go through the @/ alias (an app's src) or the root's #<name>/ imports (tests)`,
  }));
}

function imports(root: string, aliases: readonly [string, string][], app: string, file: string): Violation[] {
  const out: Violation[] = [];
  const here = featureOf(file);
  // an entry is src/entry/<target>.ts, or one of the agent commands, src/entry/agent-tools/<command>.ts (and what is in a folder beside it)
  const entry = /^apps\/backend\/src\/entry\/([\w-]+)(?:\.ts|\/.+)$/.exec(file)?.[1];
  // the web app's shell loads a feature's screen lazily, by its path
  const lazy = file.startsWith('apps/web/src/app/');
  out.push(...relativeImports(root, `apps/${app}`, here?.feature ?? '(outside features)', file));
  for (const { path, kind } of transpilerFor(file).scanImports(readFileSync(join(root, file), 'utf8'))) {
    const to = targetOf(aliases, file, path);
    const there = to ? featureOf(to) : undefined;
    if (!there || (here && here.app === there.app && here.feature === there.feature)) continue;
    const base = { place: `apps/${app}`, feature: here?.feature ?? '(outside features)', file };
    // a target's folder in a feature (features/<f>/<target>/) has its own index
    const [first = '', ...more] = there.inner.split('/');
    const inner =
      there.app === 'backend' && BACKEND_TARGETS.has(first) && more.length > 0 ? more.join('/') : there.inner;
    // a CLI's main.ts and a command compose the features' commands, which no index exports (that would loop the indexes)
    const composes = CLI_APPS.includes(app) && inner === 'command.ts' && /(?:^|\/)(?:main|command)\.ts$/.test(file);
    if (!/^(?:index(?:\.tsx?)?)?$/.test(inner) && !(lazy && kind === 'dynamic-import') && !composes)
      out.push({
        ...base,
        rule: 'deep-import',
        why: `imports ${path}; a feature is reached only through its index.ts`,
      });
    if (entry !== undefined && !(ENTRIES[entry] ?? []).includes(there.feature))
      out.push({
        ...base,
        rule: 'entry-import',
        why: `entry ${entry} composes ${there.feature}, which it does not serve`,
      });
  }
  return out;
}

export function check(root: string): Violation[] {
  const out: Violation[] = [];
  const apps = existsSync(join(root, 'apps'))
    ? readdirSync(join(root, 'apps'), { withFileTypes: true }).filter((e) => e.isDirectory())
    : [];
  const aliases = aliasesOf(root);
  for (const { name: app } of apps) {
    if (app === 't3-frontend') continue; // T3's web app with an overlay and patches, in T3's own layout (its README)
    const src = `apps/${app}/src`;
    if (!TARGET_APPS.includes(app))
      out.push({
        place: `apps/${app}`,
        feature: '(app)',
        rule: 'extra-app',
        file: `apps/${app}`,
        why: `the target apps are ${TARGET_APPS.join(', ')}; its features move into apps/backend`,
      });
    for (const file of sources(root, src)) {
      const v = layout(app, relative(src, file), src);
      if (v) out.push(v);
      out.push(...imports(root, aliases, app, file));
      if (kindOf(app) === 'backend') {
        out.push(...consoleCalls(root, `apps/${app}`, file), ...entryFolder(file), ...rawPosts(file, root));
        out.push(...sendAudience(file, root), ...placePicks(file, root));
        out.push(...reviewService(file, root), ...t3Chats(file, root), ...promptText(file, root));
        out.push(...layerUp(root, aliases, file), ...runsEffect(root, file));
      }
    }
    if (kindOf(app) === 'backend') out.push(...unmergedFeatures(root, app));
  }
  out.push(...effectRules(root));
  for (const file of sources(root, 'tests')) {
    const folder = file.split('/')[1] ?? '';
    out.push(...relativeImports(root, `tests/${folder}`, '(tests)', file));
  }
  for (const pkg of BACKEND_PACKAGES) {
    for (const file of sources(root, `${pkg}/src`)) out.push(...consoleCalls(root, pkg, file));
  }
  return out;
}

export function report(found: Violation[]): string {
  const lines: string[] = [];
  const places = [...new Set(found.map((v) => v.place))].sort();
  for (const place of places) {
    const mine = found.filter((v) => v.place === place);
    lines.push(`${place}: ${mine.length}`);
    for (const feature of [...new Set(mine.map((v) => v.feature))].sort()) {
      const inFeature = mine.filter((v) => v.feature === feature);
      lines.push(`  ${feature}: ${inFeature.length}`);
      for (const v of inFeature) lines.push(`    ${v.rule}: ${v.file}: ${v.why}`);
    }
  }
  const rules = [...new Set(found.map((v) => v.rule))].sort();
  lines.push('', ...rules.map((r) => `${r}: ${found.filter((v) => v.rule === r).length}`));
  return lines.join('\n');
}

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? join(import.meta.dir, '..'));
  const found = check(root);
  process.stdout.write(`${report(found)}\n`);
  process.stdout.write(`arch-check: ${found.length} violation(s)\n`);
  if (found.length) process.exit(1);
}
