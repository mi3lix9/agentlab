// Environment, secrets and paths (read once at start) and the hub-editable settings (re-read on every use).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CompanionStore,
  normalise,
  type Choice,
  type ConfigSnapshot,
  type Field,
  type GithubPair,
} from '@agentlab/companion-store';
import { ADAPTERS, adapter, isChatApp, qualify } from '@agentlab/cluster';
import { logger } from '@agentlab/log';

const env = process.env;

export const SECRETS = env['COMPANION_SECRETS'] ?? '/secrets';

export function secret(name: string): string {
  return readFileSync(join(SECRETS, name), 'utf8').trim();
}

// The secret, or '' when the file is missing.
export function optionalSecret(name: string): string {
  try {
    return secret(name);
  } catch {
    return '';
  }
}

export const NAME = env['COMPANION_NAME'] || 'Companion';
export const ID = env['COMPANION_ID'] || NAME.toLowerCase();
// The chat apps it runs, its home app first (where what belongs to no conversation goes), each with its own secrets.
const listed = (env['COMPANION_APPS'] || 'slack')
  .split(',')
  .map((a) => a.trim().toLowerCase())
  .filter(Boolean);
export const APP_IDS: readonly string[] = listed.length ? listed : ['slack'];
// The apps where auto-reply starts on (cluster.toml [auto_reply]); the owner's hub value still wins.
export function appList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean);
}
const AUTO_REPLY_APPS = appList(env['COMPANION_AUTO_REPLY_APPS']);
// Its other chat apps, still missing required secrets (the launcher leaves them out of COMPANION_APPS).
export const NEEDS_SETUP: string[] = (env['COMPANION_NEEDS_SETUP'] ?? '').split(',').filter(Boolean);
// Each app's secrets, by file. WhatsApp has no owner file: the account linked to it is the owner's own (learnOwner).
export const OWNER_FILES: Readonly<Record<string, string>> = Object.fromEntries(
  ADAPTERS.filter((a) => a.secrets.owner).map((a) => [a.id, a.secrets.owner]),
);
export const TOKEN_FILES: Readonly<Record<string, string>> = Object.fromEntries(
  ADAPTERS.map((a) => [a.id, a.secrets.token]),
);
// The owner's user id in each app it runs, as its transport hands ids out (qualified for a qualified app): the only
// person it works for, whichever app they write from.
export const OWNERS = new Map<string, string>();
for (const app of APP_IDS) {
  const file = OWNER_FILES[app];
  if (file) OWNERS.set(app, qualify(app, secret(file)));
}

// The owner in its first app; '' for WhatsApp until they link it.
export function owner(): string {
  return OWNERS.get(APP_IDS[0] ?? '') ?? '';
}

// The owner, whichever app they write from (each app's ids are its own, so they never collide).
export function isOwner(uid: string | null | undefined): boolean {
  return Boolean(uid) && [...OWNERS.values()].includes(uid ?? '');
}

export function ownerIn(app: string): string {
  return OWNERS.get(app) ?? '';
}

// The owner's id in an app where it is whoever linked their account to the companion (WhatsApp).
export function learnOwner(app: string, uid: string): void {
  if (uid) OWNERS.set(app, uid);
  else OWNERS.delete(app);
}

export const AGENT = env['COMPANION_AGENT'] || 'agent';
export const BRIDGE = env['COMPANION_BRIDGE'] || `http://agent-${AGENT}:8790`; // the agent's Accounts bridge
export const T3 = env['COMPANION_T3'] || '/t3'; // the agent's ~/.t3/userdata (read-only)
// The same folder twice: FILES as mounted here, AGENT_FILES as the agent sees it.
export const FILES = join(env['COMPANION_FILES'] || '/files', ID);
export const AGENT_FILES = `/workspace/.companion/${ID}`;
export const DATA = env['COMPANION_DATA'] || '/data';
// Seconds a Telegram guest query is held for the answer itself (Telegram does not say how long one stays answerable);
// past it a bare "…" answers it and the answer replaces that.
export const GUEST_HOLD = Number(env['COMPANION_GUEST_HOLD'] || 8);
export const API_PORT = Number(env['COMPANION_PORT'] || 8792); // the hub's calls (contracts/companion.ts)

// Seconds.
export const POLL = 1.5; // a turn's end is seen within this
export const SLOW_POLL = 3;
export const SETTLE = 60; // an orchestrator's wait for more workers before its turn counts as finished
export const RESUME_GRACE = 5 * 60; // T3 resumes runs a restart interrupted; this long it gets
export const AGENT_DOWN_LIMIT = 30 * 60; // while the agent is unreachable nothing is concluded, for at most this long
export const STATUS_EVERY = 8; // minimum between live edits of a thinking line
export const REQ_SETTLE = 20; // wait for a burst of messages to the owner to finish
export const RECENT = 15 * 60; // a new message's context in a channel: the messages this long before it
export const RECENT_DM = 3 * 86400; // ...and in a DM (up to DM_LINES messages)
export const DM_LINES = 20;
export const HISTORY_DAYS = 3;

// Team and dry-run modes, and errands, read the owner's own conversations: only Slack's user token can.
export const OWNER_MODES = APP_IDS.some((app) => isChatApp(app) && adapter(app).workspace);
export const ALL_MODES: Choice[] = [
  {
    value: 'tag',
    label: 'Restricted',
    help: `Only when someone tags it.${OWNER_MODES ? " A tag on someone's message runs it as an errand for them." : ''}`,
  },
  {
    value: 'team',
    label: 'Team',
    help: 'Also picks up small errands people send you; replies still wait for your Send.',
  },
  {
    value: 'owner',
    label: 'Dry run',
    help: 'Practice: you play the colleague, and nothing is ever sent to anyone else.',
  },
];
const MODES = OWNER_MODES ? ALL_MODES : ALL_MODES.slice(0, 1);
const REVIEW_CHOICES: Choice[] = [
  { value: 'team', label: 'Everyone on the team', help: 'Not guests or other workspaces.' },
  { value: 'access', label: 'People who can give it work' },
  { value: 'off', label: 'Only you' },
];

// Grouped by the question a person comes to settings with (the hub shows one group at a time); help is one line.
export const SCHEMA: Field[] = [
  { key: 'mode', label: 'When it takes work', type: 'choice', options: MODES, help: '', default: 'tag', group: 'who' },
  {
    key: 'access',
    label: 'People who can give it work',
    type: 'people',
    when: { mode: ['tag', 'team'] },
    default: [],
    help: `Besides you, they can tag or DM @${NAME}. Anything sensitive they ask for waits for your OK.`,
    group: 'who',
  },
  {
    key: 'requests_channel',
    label: 'Requests channel',
    type: 'text',
    source: 'channels',
    default: '',
    when: { mode: ['tag', 'team'] },
    help: `Anyone can tag @${NAME} there (invite it first); you approve each ask, and it answers in the thread.`,
    group: 'who',
  },
  {
    key: 'review_requests',
    label: 'Who can ask for reviews',
    type: 'choice',
    options: REVIEW_CHOICES.filter((o) => OWNER_MODES || o.value !== 'team'),
    when: { mode: ['tag', 'team'] },
    default: OWNER_MODES ? 'team' : 'access',
    help: 'They send it a pull request link; the review joins your batch and they get the result.',
    group: 'reviews',
  },
  {
    key: 'review_slots',
    label: 'Reviews at a time',
    type: 'choice',
    options: [1, 2, 3, 4, 5, 6].map((n) => ({ value: String(n), label: String(n) })),
    default: '4',
    help: 'More finishes a batch sooner and uses more memory.',
    group: 'reviews',
  },
  {
    key: 'github_user',
    label: 'Your GitHub username',
    type: 'text',
    source: 'github_people',
    default: '',
    help: 'Your own pull requests are listed first.',
    group: 'reviews',
  },
  {
    key: 'github_people',
    label: 'GitHub people',
    type: 'links',
    default: [],
    help: 'Pair someone with their GitHub name and they get their review results.',
    group: 'reviews',
  },
  {
    key: 'qa_evidence_repo',
    label: 'QA screenshots repository',
    type: 'text',
    default: '',
    source: 'github_repos',
    help: 'A private repository for QA screenshots, never the reviewed one; pruned after 60 days.',
    group: 'reviews',
  },
  {
    key: 'publish_channel',
    label: 'Product updates channel',
    type: 'text',
    source: 'channels',
    default: '',
    help: 'Where approved product-update drafts are posted.',
    group: 'posts',
  },
  {
    key: 'org',
    label: 'Where you work',
    type: 'text',
    default: 'the company',
    help: 'Tells the agent who counts as a colleague and what is outside.',
    group: 'advanced',
  },
  {
    key: 'default_project',
    label: 'Default project',
    type: 'text',
    default: '/workspace',
    help: "The folder in the agent's /workspace for tasks that name no project.",
    group: 'advanced',
  },
  {
    key: 'auto_retry',
    label: 'Retry when the model is busy',
    type: 'bool',
    default: true,
    help: 'Says "continue" after 30 s, 90 s and 3 min when a run fails on capacity or rate limits.',
    group: 'advanced',
  },
];

export const COMP = new CompanionStore({ name: ID, agent: AGENT, dir: DATA, schema: SCHEMA });
export const log = logger(`companion-${ID}`);

function text(key: string): string {
  const v = COMP.setting(key);
  return typeof v === 'string' ? v.trim() : '';
}

export function mode(): string {
  return String(COMP.setting('mode'));
}

export function config(): ConfigSnapshot {
  return COMP.config();
}

// The app the owner made home on the hub ('' when none is set: chat.home() then takes its first app).
export function home(): string {
  return COMP.config().home;
}

// The apps the owner turned off on the hub (chat reads them once, at start: pausing restarts the companion).
export function paused(): string[] {
  return COMP.config().paused;
}

export function noticePrefs(): Record<string, string> {
  return COMP.config().notices;
}

export function rules(): Record<string, unknown>[] {
  return COMP.config().rules;
}

// Each channel's features, by the transport capability that makes them possible.
type Capability =
  | 'ACTS_AS_OWNER'
  | 'TOPICS'
  | 'GROUP_TOPICS'
  | 'TRIGGER'
  | 'NATIVE'
  | 'GROUP_DIRECT'
  | 'TEAM_GROUPS'
  | 'GROUP_ACCESS'
  | 'GUEST_FILES'
  | 'AUTO_SETTLE'
  | 'ROUTE_BY_NAME'
  | 'AUTO_REPLY';
export const FEATURES: Readonly<Record<Capability, Field>> = {
  ACTS_AS_OWNER: {
    key: 'errands',
    label: 'Errands from your own conversations',
    help: `${NAME} notices what people ask you directly and offers to handle it as you.`,
    type: 'bool',
    default: true,
  },
  AUTO_REPLY: {
    key: 'auto_reply',
    label: 'Answers when needed',
    help: `${NAME} reads each message of yours and of people with access here, untagged, and a decision model judges: asked of it, it answers; something useful to add, it chimes in. One model call per message. cluster.toml [auto_reply] sets where it starts on, the provider, the model and the threshold. On Telegram, turn the bot's privacy mode off in @BotFather so it sees group messages.`,
    type: 'bool',
    default: false,
  },
  TOPICS: {
    key: 'topics',
    label: 'Topics as task threads',
    help: 'Each task gets a topic of its own in your private chat.',
    type: 'bool',
    default: true,
  },
  GROUP_TOPICS: {
    key: 'group_topics',
    label: 'Topics in groups as task threads',
    help: "In a group with topics, a topic is a task: an ask in General opens one, and '@bot done' closes it (the bot needs the right to manage topics).",
    type: 'bool',
    default: false,
  },
  NATIVE: {
    key: 'native',
    label: 'Answer groups like a member',
    help: `In groups ${NAME} replies to the question itself, with no footers or helper lines, in a teammate's tone, and @mentions the people its answer names.`,
    type: 'bool',
    default: false,
  },
  GROUP_DIRECT: {
    key: 'group_direct',
    label: 'Colleagues are answered in the group',
    help: `A colleague's ask in a group is answered there: no case in your private chat, and only approvals reach you. Only the group's admins can give it work there; anyone else gets a polite no.`,
    type: 'bool',
    default: false,
  },
  TEAM_GROUPS: {
    key: 'team_groups',
    label: 'Team groups',
    help: 'Chat ids of groups (comma-separated) where everyone counts as an admin, so the admins-only limit does not apply.',
    type: 'text',
    default: '',
  },
  GROUP_ACCESS: {
    key: 'group_access',
    label: 'Everyone in your groups has access',
    help: `Anyone who writes in a group you added ${NAME} to can give it work there while this is on. Nobody is added to your access list.`,
    type: 'bool',
    default: false,
  },
  GUEST_FILES: {
    key: 'guest_files_chat',
    label: 'Storage chat for guest reply files',
    help: `A reply to a guest mention can't upload files, so ${NAME} posts each one silently to this chat (an id of a private group or channel it can post in), takes Telegram's file id and deletes it there. Empty: the reply names its files instead.`,
    type: 'text',
    default: '',
  },
  AUTO_SETTLE: {
    key: 'auto_settle',
    label: 'Settle each task chat when its turn ends',
    help: "Tells each task's T3 chat to settle itself (the agent's own t3_thread_organize) at the end of every turn.",
    type: 'bool',
    default: false,
  },
  ROUTE_BY_NAME: {
    key: 'route_by_name',
    label: 'Choose the project by name only',
    help: 'A new chat goes to another project only when the ask (or its channel) names it; otherwise it lands in the default project.',
    type: 'bool',
    default: false,
  },
  TRIGGER: {
    key: 'trigger',
    label: 'Word that calls it',
    help: `In any chat, a message of yours that starts with it calls ${NAME} there (a slash, then 1-30 letters).`,
    type: 'text',
    default: `/${ID}`,
  },
};

// A field's default on one app: auto-reply starts on where cluster.toml lists the app, the rest as declared.
export function defaultOf(
  field: Field,
  app: string,
  autoReplyApps: readonly string[] = AUTO_REPLY_APPS,
): Field['default'] {
  return field.key === FEATURES.AUTO_REPLY.key ? autoReplyApps.includes(app) : field.default;
}

// A feature's value on one app's channel: the owner's, checked with its Field, else its default.
export function feature(app: string, key: string): unknown {
  const field = Object.values(FEATURES).find((f) => f.key === key);
  if (!field) throw new Error(`no feature ${key}`);
  const stored = COMP.config().features[app] ?? {};
  return normalise(field, key in stored ? stored[key] : defaultOf(field, app))[0];
}

export function instructions(scope: string): string {
  return (COMP.config().instructions[scope] ?? '').trim();
}

// With auto-reply on, a message opening with its name counts at once, with no model call; '' while it is off.
export function callName(app: string): string {
  return feature(app, 'auto_reply') === true ? NAME : '';
}

// Dry-run mode (stored as 'owner'): the owner plays the colleague and nothing goes to anyone else.
export function dryRun(): boolean {
  return mode() === 'owner';
}

export function accessList(): string[] {
  const v = COMP.setting('access');
  return Array.isArray(v) ? v.map(String) : [];
}

// The owner, or someone they gave access to (not in dry run).
export function hasAccess(user: string | null | undefined): boolean {
  return isOwner(user) || (!dryRun() && Boolean(user) && accessList().includes(user ?? ''));
}

// The owner gave `user` access (on) or took it back from a chat app; false when it already was so.
export function giveAccess(user: string, on: boolean): boolean {
  const people = accessList();
  if (people.includes(user) === on) return false;
  COMP.setSettings({ access: on ? [...people, user] : people.filter((p) => p !== user) });
  return true;
}

export function autoRetry(): boolean {
  return COMP.setting('auto_retry') === true;
}

export function org(): string {
  return text('org') || 'the company';
}

export function defaultProject(): string {
  return text('default_project') || '/workspace';
}

// Rewrite the channel settings that hold `old` to `next` (a Telegram group that became a supergroup got a new id).
export function replaceChannel(old: string, next: string): string[] {
  const keys = SCHEMA.filter((f) => f.source === 'channels' && COMP.setting(f.key) === old).map((f) => f.key);
  COMP.setSettings(Object.fromEntries(keys.map((k) => [k, next])));
  return keys;
}

export function requestsChannel(): string {
  return text('requests_channel');
}

export function publishChannel(): string {
  return text('publish_channel');
}

export function evidenceRepo(): string {
  return text('qa_evidence_repo');
}

// How many reviews run at once (hub setting, applies live: the reviews queue's global concurrency).
export function reviewSlots(): number {
  const n = Number.parseInt(String(COMP.setting('review_slots')), 10);
  return Number.isNaN(n) ? 4 : Math.max(1, n);
}

export function githubUser(): string {
  return text('github_user');
}

export function reviewRequests(): string {
  return String(COMP.setting('review_requests'));
}

// The chat app user id linked to this GitHub login (case-insensitive), or ''.
export function slackForGithub(login: string | null | undefined): string {
  const want = (login ?? '').toLowerCase();
  const pairs = COMP.setting('github_people') as GithubPair[];
  return (want && pairs.find((p) => p.github.toLowerCase() === want)?.slack) || '';
}

// Prompt text describing the owner's work tools, from the optional secret work-tools.md.
export function workTools(): string {
  return optionalSecret('work-tools.md');
}
