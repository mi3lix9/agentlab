// What a companion is of its process: its name, environment, secrets, folders, owners, event log and the settings the
// hub edits (re-read on every use). `CompanionConfig` is the service: `make` reads the environment once and opens the
// companion's database, and its layer registers what it made, so the features that run inside a companion reach it
// through the handles below, while loading such a feature in another service (the hub reads the polls' table, the agent's
// Accounts and its `watch` command load the watches) never opens the companion's files or database. Each handle reads the
// registered config when it is used, so a spy on it is seen at once.
import { join } from 'node:path';
import { secretsIn } from '@agentlab/platform/chat/secret';
import { CompanionStore, normalise, type ConfigSnapshot, type GithubPair } from '@agentlab/platform/companion';
import type { ChannelSetting } from '@agentlab/core/channels';
import type { SettingsPatch } from '@agentlab/core/hub-companion';
import { adapter, isChatApp } from '@agentlab/core/chat-apps';
import { logger } from '@agentlab/platform/log';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { Context, Layer } from 'effect';
import { provide } from './companion-runtime.ts';
import {
  Attached,
  OUTBOX_KEEP_DEFAULT_DAYS,
  allModes,
  featureTable,
  keyFor,
  settingsSchema,
} from './utils/companion-schema.ts';
import { lazy, registry } from './utils/lazy.ts';

// What the companion reads of the process, and how its settings are kept (the companions feature's settings service).
export interface CompanionConfigOptions {
  env: Readonly<Record<string, string | undefined>>;
  settings: {
    value(key: string): unknown; // a setting's value as the settings rule reads it (else its default)
    set(values: Record<string, unknown>): void; // the companion's own change of its settings
    stored(key: string): unknown; // what is saved under a key as it was saved, undefined when nothing is
    retire(keys: readonly string[]): void; // takes retired keys out of the saved settings
    // the hub's or the host's change (contracts' hubCompanion.settings): -> the new version; throws a refusal's reason
    patch(change: SettingsPatch): number;
  };
}

function build({ env, settings: kept }: CompanionConfigOptions) {
  const SECRETS = env['COMPANION_SECRETS'] ?? '/secrets';
  const SECRET = secretsIn(SECRETS);

  const secret = (name: string): string => SECRET.required(name);

  // The secret, or '' when the file is missing.
  const optionalSecret = (name: string): string => SECRET.optional(name);

  const NAME = env['COMPANION_NAME'] || 'Companion';
  const ID = env['COMPANION_ID'] || NAME.toLowerCase();

  // Its chat apps are channels on the person's channels service: the service, and the channels it is attached to there,
  // its default channel first (agentctl renders both).
  const CHANNELS_URL = env['COMPANION_CHANNELS_URL'] ?? '';
  const CHANNELS_KEY = env['COMPANION_CHANNELS_KEY'] || '/channels/key';
  const CHANNELS_QUEUE_KEY = env['COMPANION_CHANNELS_QUEUE_KEY'] || '/channels/queue-key'; // its Valkey password
  const SPOOL = env['COMPANION_SPOOL'] || '/spool'; // its folder in the service's spool
  const CHANNELS: readonly Attached[] = Attached.parse(JSON.parse(env['COMPANION_CHANNELS'] || '[]'));

  // What the companion talks in, its home first (where what belongs to no conversation goes).
  const KEYS: readonly string[] = CHANNELS.map(keyFor);

  const appOfKey = (key: string): string => CHANNELS.find((c) => keyFor(c) === key)?.app ?? key;

  // The owner's user id in each channel, as its transport hands ids out: the only person it works for, whichever app they
  // write from. Keyed like KEYS; each channel says its owner (learnOwner).
  const OWNERS = new Map<string, string>();

  // The owner in its first app; '' for WhatsApp until they link it.
  const owner = (): string => OWNERS.get(KEYS[0] ?? '') ?? '';

  // The owner, whichever app they write from (each app's ids are its own, so they never collide).
  const isOwner = (uid: string | null | undefined): boolean => Boolean(uid) && [...OWNERS.values()].includes(uid ?? '');

  const ownerIn = (app: string): string => OWNERS.get(app) ?? '';

  // The owner's id in an app where it is whoever linked their account to the companion (WhatsApp).
  const learnOwner = (app: string, uid: string): void => {
    if (uid) OWNERS.set(app, uid);
    else OWNERS.delete(app);
  };

  const AGENT = env['COMPANION_AGENT'] || 'agent';
  const BRIDGE = env['COMPANION_BRIDGE'] || `http://agent-${AGENT}:8790`; // the agent's Accounts bridge
  // The same folder twice: FILES as mounted here, AGENT_FILES as the agent sees it.
  const FILES = join(env['COMPANION_FILES'] || '/files', ID);
  const AGENT_FILES = `/workspace/.companion/${ID}`;
  const DATA = env['COMPANION_DATA'] || '/data';
  // ms a Telegram guest query is held for the answer itself (Telegram does not say how long one stays answerable); past it
  // a bare "…" answers it and the answer replaces that. COMPANION_GUEST_HOLD is in seconds, as the agentctl files give it.
  const GUEST_HOLD_MS = Number(env['COMPANION_GUEST_HOLD'] || 8) * SECOND_MS;
  const API_PORT = Number(env['COMPANION_PORT'] || 8792); // the hub's calls (contracts/companion.ts)

  const OWNER_MODES = KEYS.map(appOfKey).some((app) => isChatApp(app) && adapter(app).workspace);
  const ALL_MODES = allModes(OWNER_MODES);
  const SCHEMA = settingsSchema(NAME, OWNER_MODES);
  const FEATURES = featureTable(NAME, ID);

  const COMP = new CompanionStore({ name: ID, agent: AGENT, dir: DATA, schema: SCHEMA });
  const github = {
    appId: () => api.optionalSecret('github-app-id.txt'),
    appKey: () => api.optionalSecret('github-app-key.pem'),
  };
  provide({ db: COMP.db, dir: DATA, files: FILES, schema: SCHEMA, github });
  const log = logger(`companion-${ID}`);

  // A setting's value as the settings rule reads it (else its default).
  const setting = (key: string): unknown => kept.value(key);

  // The companion's own change of its settings (the owner's /allow in a chat, a group's new id).
  const setSettings = (values: Record<string, unknown>): void => {
    kept.set(values);
  };

  // What is saved under a key as it was saved (undefined when nothing is), and taking a retired key out: for an upgrade.
  const stored = (key: string): unknown => kept.stored(key);
  const retire = (keys: readonly string[]): void => {
    kept.retire(keys);
  };

  // The hub's or the host's change of its settings, checked first.
  const patchSettings = (change: SettingsPatch): number => kept.patch(change);

  const text = (key: string): string => {
    const v = api.setting(key);
    return typeof v === 'string' ? v.trim() : '';
  };

  const mode = (): string => String(api.setting('mode'));

  const config = (): ConfigSnapshot => COMP.config();

  // What the owner set on this companion's attachments, as the channels service keeps it: asked at start, then told
  // whenever it changes.
  let channelSettings: readonly ChannelSetting[] = [];

  const useSettings = (list: readonly ChannelSetting[]): void => {
    channelSettings = list;
  };

  const useSetting = (channel: string, home: boolean, paused: boolean, features: Record<string, unknown>): void => {
    channelSettings = channelSettings.map((s) => (s.channel === channel ? { ...s, home, paused, features } : s));
  };

  // The key of the channel the owner made home ('' when none is set: chat.home() then takes its first channel).
  const home = (): string => {
    const made = channelSettings.find((s) => s.home);
    const channel = CHANNELS.find((c) => c.channel === made?.channel);
    return channel ? keyFor(channel) : '';
  };

  // The keys of the channels the owner turned off (chat reads them as channels plug in, and when told of a change).
  const paused = (): string[] =>
    CHANNELS.filter((c) => channelSettings.some((s) => s.channel === c.channel && s.paused)).map(keyFor);

  const noticePrefs = (): Record<string, string> => COMP.config().notices;

  const rules = (): Record<string, unknown>[] => COMP.config().rules;

  // A feature's value on one channel (by its key): the owner's, as the channels service keeps it on the attachment,
  // checked with its Field, else its default.
  const feature = (channelKey: string, key: string): unknown => {
    const field = Object.values(FEATURES).find((f) => f.key === key);
    if (!field) throw new Error(`no feature ${key}`);
    const channel = CHANNELS.find((c) => keyFor(c) === channelKey)?.channel;
    const stored = channelSettings.find((s) => s.channel === channel)?.features ?? {};
    return normalise(field, key in stored ? stored[key] : field.default)[0];
  };

  const instructions = (scope: string): string => (COMP.config().instructions[scope] ?? '').trim();

  // Dry-run mode (stored as 'owner'): the owner plays the colleague and nothing goes to anyone else.
  const dryRun = (): boolean => api.mode() === 'owner';

  const accessList = (): string[] => {
    const v = api.setting('access');
    return Array.isArray(v) ? v.map(String) : [];
  };

  // The owner, or someone they gave access to (not in dry run).
  const hasAccess = (user: string | null | undefined): boolean =>
    api.isOwner(user) || (!api.dryRun() && Boolean(user) && api.accessList().includes(user ?? ''));

  // The owner gave `user` access (on) or took it back from a chat app; false when it already was so.
  const giveAccess = (user: string, on: boolean): boolean => {
    const people = api.accessList();
    if (people.includes(user) === on) return false;
    api.setSettings({ access: on ? [...people, user] : people.filter((p) => p !== user) });
    return true;
  };

  const autoRetry = (): boolean => api.setting('auto_retry') === true;

  // A colleague's DM to the bot stays there: answered in it, never a case in the owner's private chat (hub setting, on unless turned off).
  const colleagueDmsPrivate = (): boolean => api.setting('colleague_dms_private') !== false;

  // Days its sent messages and activity are kept (hub setting, applies live); 0: forever.
  const retentionDays = (): number => {
    const n = Math.trunc(Number(api.setting('retention')));
    return Number.isNaN(n) || n < 1 ? 0 : n;
  };

  // Days a finished task's or review's outbox files are kept (hub setting, applies live); the default when it reads wrong.
  const outboxKeepDays = (): number => {
    const n = Math.trunc(Number(api.setting('outbox_keep')));
    return Number.isNaN(n) || n < 1 ? OUTBOX_KEEP_DEFAULT_DAYS : n;
  };

  const org = (): string => text('org') || 'the company';

  const defaultProject = (): string => text('default_project') || '/workspace';

  // Rewrite the channel settings that hold `old` to `next` (a Telegram group that became a supergroup got a new id).
  const replaceChannel = (old: string, next: string): string[] => {
    const keys = SCHEMA.filter((f) => f.source === 'channels' && api.setting(f.key) === old).map((f) => f.key);
    api.setSettings(Object.fromEntries(keys.map((k) => [k, next])));
    return keys;
  };

  const requestsChannel = (): string => text('requests_channel');

  const publishChannel = (): string => text('publish_channel');

  const evidenceRepo = (): string => text('qa_evidence_repo');

  // The Reviews switch (hub setting, applies live): off, a review someone else asks for is turned down; the owner's own run.
  const reviewsOn = (): boolean => api.setting('reviews') !== false;

  // How many reviews run at once (hub setting, applies live: the reviews queue's global concurrency).
  const reviewSlots = (): number => {
    const n = Math.trunc(Number(api.setting('review_slots')));
    return Number.isNaN(n) ? 4 : Math.max(1, n);
  };

  const githubUser = (): string => text('github_user');

  const reviewRequests = (): string => String(api.setting('review_requests'));

  // The chat app user id linked to this GitHub login (case-insensitive), or ''.
  const slackForGithub = (login: string | null | undefined): string => {
    const want = (login ?? '').toLowerCase();
    const pairs = api.setting('github_people') as GithubPair[];
    return (want && pairs.find((p) => p.github.toLowerCase() === want)?.slack) || '';
  };

  // Prompt text describing the owner's work tools, from the optional secret work-tools.md.
  const workTools = (): string => api.optionalSecret('work-tools.md');

  // each member calls the others through this object, so a spy on one is seen by the rest
  const api = {
    SECRETS,
    SECRET,
    secret,
    optionalSecret,
    NAME,
    ID,
    CHANNELS_URL,
    CHANNELS_KEY,
    CHANNELS_QUEUE_KEY,
    SPOOL,
    CHANNELS,
    keyFor: (c: Attached): string => keyFor(c),
    KEYS,
    appOfKey,
    OWNERS,
    owner,
    isOwner,
    ownerIn,
    learnOwner,
    AGENT,
    BRIDGE,
    FILES,
    AGENT_FILES,
    DATA,
    GUEST_HOLD_MS,
    API_PORT,
    POLL_MS: 1500, // a review's wait for its chat to settle looks this often
    IDLE_MS: 3 * SECOND_MS, // the pass runs on a change in a followed chat, or after this long without one
    BEAT_MS: 5 * SECOND_MS, // the hub's heartbeat (what the container's healthcheck reads) is written this often
    SLOW_POLL_MS: 3 * SECOND_MS,
    SETTLE_MS: MINUTE_MS, // an orchestrator's wait for more workers before its turn counts as finished
    RESUME_GRACE_MS: 5 * MINUTE_MS, // T3 resumes runs a restart interrupted; this long it gets
    AGENT_DOWN_LIMIT_MS: 30 * MINUTE_MS, // while the agent is unreachable nothing is concluded, for at most this long
    AGENT_RESTART_MS: 5 * MINUTE_MS, // an agent gone this long is an outage, not a restart (a reload or a recreate)
    STATUS_EVERY_MS: 8 * SECOND_MS, // minimum between live edits of a thinking line
    REQ_SETTLE_MS: 20 * SECOND_MS, // wait for a burst of messages to the owner to finish
    HISTORY_DAYS: 3,
    OWNER_MODES,
    ALL_MODES,
    SCHEMA,
    COMP,
    log,
    setting,
    setSettings,
    stored,
    retire,
    patchSettings,
    mode,
    config,
    useSettings,
    useSetting,
    home,
    paused,
    noticePrefs,
    rules,
    FEATURES,
    feature,
    instructions,
    dryRun,
    accessList,
    hasAccess,
    giveAccess,
    autoRetry,
    colleagueDmsPrivate,
    retentionDays,
    outboxKeepDays,
    org,
    defaultProject,
    replaceChannel,
    requestsChannel,
    publishChannel,
    evidenceRepo,
    reviewsOn,
    reviewSlots,
    githubUser,
    reviewRequests,
    slackForGithub,
    workTools,
  };
  return api;
}

export type CompanionConfigApi = ReturnType<typeof build>;

const registered = registry<CompanionConfigApi>('the companion is not started: it registers its config at start');
const use = registered.use;

export function useCompanionConfig(config: CompanionConfigApi): void {
  registered.register(config);
}

export class CompanionConfig extends Context.Service<CompanionConfig, CompanionConfigApi>()(
  'agentlab/CompanionConfig',
) {
  static make(options: CompanionConfigOptions): CompanionConfigApi {
    return build(options);
  }

  // Made once from the environment, and registered for the features that reach it through the handles below.
  static layer(options: CompanionConfigOptions): Layer.Layer<CompanionConfig> {
    return Layer.sync(CompanionConfig, () => {
      const config = CompanionConfig.make(options);
      useCompanionConfig(config);
      return config;
    });
  }
}

// The companion's constants by `config.NAME`, the rest by the names it has there.
export const config = lazy(use);
export const COMP = lazy(() => use().COMP);
export const log = lazy(() => use().log);
export const autoRetry: CompanionConfigApi['autoRetry'] = () => use().autoRetry();
export const dryRun: CompanionConfigApi['dryRun'] = () => use().dryRun();
export const hasAccess: CompanionConfigApi['hasAccess'] = (user) => use().hasAccess(user);
export const isOwner: CompanionConfigApi['isOwner'] = (uid) => use().isOwner(uid);
export const mode: CompanionConfigApi['mode'] = () => use().mode();
export const org: CompanionConfigApi['org'] = () => use().org();
export const owner: CompanionConfigApi['owner'] = () => use().owner();
export const ownerIn: CompanionConfigApi['ownerIn'] = (app) => use().ownerIn(app);
export const publishChannel: CompanionConfigApi['publishChannel'] = () => use().publishChannel();
export const slackForGithub: CompanionConfigApi['slackForGithub'] = (login) => use().slackForGithub(login);
export const workTools: CompanionConfigApi['workTools'] = () => use().workTools();
