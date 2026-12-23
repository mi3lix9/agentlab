// The hub's upstreams for tests (hub/tests/fake_agent.py ported, plus the host API and the Docket service that replace
// the watcher's files and the agents' Docket): each served from its contract with Fastify, reached through one fetch
// the hub is given. URLs: http://agents/<id>/..., http://host/..., http://docket/..., http://bark/... (anything else
// is unreachable).
import { person } from '@agentlab/platform/cluster';
import { refuse, serve, useContracts } from '@agentlab/platform/rpc/fastify';
import {
  accounts,
  KEY_HEADER as ACCOUNTS_KEY_HEADER,
  type CodeIndexHealth,
  type Flow,
  type Nudge,
  type Page,
  type Summary,
} from '@agentlab/core/accounts';
import type { Output } from '@agentlab/core';
import { docket } from '@agentlab/core/docket';
import { DEFAULT_SETTINGS, type ModelSettings } from '@agentlab/core/models';
import type { KeepaliveView } from '@agentlab/core/keepalive';
import type { QaKits } from '@agentlab/core/qa-kits';
import { modelsView } from './models.ts';
import { diskOf, summarize } from '@agentlab/core/storage';
import {
  host,
  type CleanupLog,
  type Container,
  type DepsRun,
  type Event,
  type HeldUpdate,
  type Manage,
  type Usage,
} from '@agentlab/core/host';
import { channels, type ChannelSetting, type ChannelStatus } from '@agentlab/core/channels';
import { refusalOf } from '@agentlab/core/channel-settings';
import { people as peopleCalls, type PeopleView } from '@agentlab/core/people';
import { jobs, type JobView, type ScheduleView } from '@agentlab/core/jobs';
import { hubCompanion } from '@agentlab/core/hub-companion';
import { patchCompanionSettings } from './companion-settings.ts';
import { watchOwner, type WatchView } from '@agentlab/core/watch';
import type { T3Frontend } from '@agentlab/core/t3-frontend';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOUR_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { activityToWire, runtime } from '@agentlab/core/runtime';
import { activity, NO_CHATS } from '@agentlab/t3/db/activity';
import { readSync } from '#tests/support/t3/read.ts';
import { watch } from '@agentlab/t3/db/watch';
import Fastify, { type FastifyInstance } from 'fastify';
import { AGENTS, COMPANION, GB, NOW, OTHER } from './fixtures.ts';
import { CHECKS } from './t3db.ts';
import { fakeGroup, fakeWatches } from './watches.ts';

const NOW_MS = NOW * SECOND_MS; // the host's own times are epoch ms; fixtures' NOW is seconds

// a code index paused by a missing program, in the Accounts app's words
const MISSING = 'The code index (codebase-memory-mcp) is not installed at /usr/local/bin/codebase-memory-mcp';
const FIX =
  'agentctl update on the host reinstalls it, or agentctl doctor says what is wrong; indexing then starts again on its own.';

export const AGENT_URL = 'http://agents/{id}';
export const HOST_URL = 'http://host';
export const DOCKET_URL = 'http://docket';
export const DOCKET_PUBLISHED_HOST = 'docket-published'; // its listener for a published port's person

function flow(key: string, name: string, signedIn = true): Flow {
  return {
    key,
    name,
    hint: `Sign in to ${name}.`,
    mode: 'default',
    signedIn,
    detail: signedIn ? 'signed in as admin@example.com' : '',
    active: false,
    url: '',
    code: '',
    done: false,
    screen: '',
  };
}

function nudge(run: string, title: string, state: Nudge['state'], stoppedAgo: number, resetsIn: number | null): Nudge {
  const now = Date.now() / 1000;
  const resets = resetsIn === null ? null : now + resetsIn;
  return {
    run,
    thread: `thread-${run}`,
    title,
    stopped: now - stoppedAgo,
    resets_at: resets,
    due: (resets ?? now - stoppedAgo + 3600) + 60,
    state,
    at: state === 'scheduled' ? now - stoppedAgo : now - 30,
    tries: state === 'scheduled' ? 0 : 1,
    note: '',
    by: 'schedule',
  };
}

function container(name: string, service: string, stack: string, state = 'running', status = 'Up 2 hours (healthy)') {
  return { name, service, stack, state, status, image: 'example', created: null } satisfies Container;
}

// What the agents' Accounts apps, the host and Docket answer; tests change it and look at what was asked.
export class Upstream {
  onboarded = new Set(['admin']);
  devices: Record<string, Page['devices']> = {
    admin: [
      {
        id: 's1',
        label: 'iPhone',
        ip: '203.0.113.7',
        userAgent: 'T3 iOS',
        created: '2026-11-01T09:00:00Z',
        lastSeen: '2026-11-02T09:00:00Z',
        expires: '2026-12-01T09:00:00Z',
        connected: true,
        app: 'phone',
      },
    ],
    sara: [],
    lab: [],
  };
  t3: Record<string, { db: string; environment: string }> = {}; // agent -> the T3 its Accounts app reads
  agentsRoot = ''; // the example data's agents, each with its T3 under home/.t3/userdata
  companionsRoot = ''; // the example data's companions' folders (companion.db, settings-schema.json)
  nudges: Record<string, Record<string, Nudge>> = {
    admin: {
      r1: nudge('r1', 'Contractors self-serve: stage 1 orgs migration', 'scheduled', 1800, 3400),
      r2: nudge('r2', 'Weekly digest', 'sent', 9000, -120),
      r3: { ...nudge('r3', 'Docket phone screens', 'failed', 2400, -60), note: 'usage limit reached' },
    },
  };
  settled = new Set<string>(); // nudges whose chat is settled, left alone by Nudge all
  cancelled = new Map<string, Nudge['state']>(); // a cancelled nudge's run -> its state before
  pairBodies: Record<string, unknown>[] = [];
  threadIssues = new Map<string, { identifier: string; title: string }>(); // "<agent>:<thread>" -> the issue its run works on
  t3Credentials = new Set<string>(); // pairing credentials minted and not yet redeemed (single use)
  t3Sessions = new Set<string>(); // the session cookies each agent's T3 takes, as name=value
  t3Redeemed: { agent: string; credential: string; userAgent: string; ip: string }[] = [];
  acts: { agent: string; path: string; body: unknown }[] = []; // every change asked of an agent
  down = new Set<string>(); // agents (or 'host-api', 'docket') that don't answer
  agentJobs: Record<string, JobView[]> = {};
  watches: Record<string, WatchView[]> = { admin: fakeWatches(NOW_MS) }; // each agent's PR watches
  companionJobs: Record<string, JobView[]> = {}; // each companion's own (reviews, turns, sends)
  forced: Record<string, { status: number; body: unknown }> = {}; // an agent answering this to everything
  // the Bark server: the device keys it gave out, those it holds no push token for (the phone registered with
  // notifications off), every push it was sent, and what it answers a push to a key with a token
  barkKeys = new Set<string>();
  barkTokenless = new Set<string>(['NoTokenKey']);
  barkPushes: Record<string, unknown>[] = [];
  barkAnswer: { status: number; body: unknown } = { status: 200, body: { code: 200, message: 'success' } };
  // the host
  usage: Usage = {
    at: NOW_MS,
    disks: {},
    units: {},
    pool: { size: 512 * GB, used: 140 * GB, avail: 372 * GB },
    people: {
      'admin@example.com': { size: 60 * GB, used: 21 * GB, avail: 39 * GB },
      'sara@example.com': { size: 60 * GB, used: 50 * GB, avail: 10 * GB },
    },
    converts: {},
    images: [],
    scan: {
      at: NOW_MS - 600 * SECOND_MS,
      took: 41 * SECOND_MS,
      stored: true,
      units: {},
      items: [
        { agent: 'admin', path: '', bytes: 21 * GB },
        { agent: 'admin', path: 'home', bytes: 12 * GB },
        { agent: 'admin', path: 'workspace', bytes: 9 * GB },
        { agent: 'admin', path: 'home/.cache', bytes: 6 * GB },
        { agent: 'admin', path: 'workspace/app', bytes: 8 * GB },
      ],
    },
    // the pool nearly full, with the build cache past its share; the WSL disk fine
    budget: summarize(
      100 * GB,
      {
        pool: 62.6 * GB,
        'host-agent': 9 * GB,
        backups: 0.05 * GB,
        'build-cache': 10 * GB,
        volumes: 0.4 * GB,
        releases: 0.9 * GB,
        queues: 0.05 * GB,
        images: 13 * GB,
        logs: 0.6 * GB,
      },
      NOW_MS - 120 * SECOND_MS,
      diskOf(120 * GB, 30 * GB),
    ),
  };
  containers: Container[] = [
    container('edge', 'edge', 'agentlab-core'),
    container('gate', 'gate', 'agentlab-core'),
    container('hub', 'hub', 'agentlab-core'),
    ...AGENTS.map((a) => container(`agent-${a}`, 'agent', `agentlab-agent-${a}`)),
    container(`companion-${COMPANION}`, 'companion', `agentlab-companion-${COMPANION}`),
    container(`companion-${OTHER}`, 'companion', `agentlab-companion-${OTHER}`),
    container('media-jellyfin-1', 'jellyfin', 'media'),
    container('stray-1', 'stray', 'someone-elses-project'),
  ];
  events: Event[] = [
    { at: NOW_MS - 60 * SECOND_MS, kind: 'secret', title: 'coolify.token changed', detail: 'read when used', ok: true },
    { at: NOW_MS - 1800 * SECOND_MS, kind: 'deploy', title: 'agentlab-core deployed', detail: '', ok: true },
    { at: NOW_MS - HOUR_MS, kind: 'cleanup', title: 'Nightly cleanup', detail: 'freed 2.1 GB', ok: true },
  ];
  hostJobs: JobView[] = [];
  hostSchedules: ScheduleView[] = [];
  hostHeld: HeldUpdate[] = [];
  hostRun: DepsRun | null = null; // the dependency job's last run
  t3Frontend: T3Frontend = {
    state: 'ready',
    url: 'http://hub.example.com:7193',
    note: '',
    fingerprint: 'a1b2 c3d4 e5f6 0718 293a 4b5c',
    wanted: '0.1.16',
    t3: '0.1.16',
    release: 'r1',
    builtAt: NOW_MS - HOUR_MS,
    since: null,
    error: '',
  };
  jobActs: { stack: string; call: string; input: unknown }[] = []; // every Jobs-page control a stack was asked for
  cleanupLog: CleanupLog = {
    preview: null,
    runs: [
      {
        at: NOW_MS - HOUR_MS,
        took: 74 * SECOND_MS,
        dry: false,
        why: 'scheduled',
        freed: 2.1e9,
        items: [
          {
            kind: 'process',
            agent: 'admin',
            name: 'bun test',
            outcome: 'cleaned',
            why: 'orphaned, its session gone; running 9 h, with 3 processes it started',
            bytes: 0,
          },
          {
            kind: 'process',
            agent: 'sara',
            name: 'headless browser',
            outcome: 'skipped',
            why: "its folder is a live chat's worktree",
            bytes: 0,
          },
          {
            kind: 'worktree',
            agent: 'admin',
            name: 'agentlab/t3code-9f2c',
            outcome: 'cleaned',
            why: 'its chats are done',
            bytes: 0,
          },
          {
            kind: 'worktree',
            agent: 'sara',
            name: 'shop/t3code-41aa',
            outcome: 'skipped',
            why: '2 uncommitted; removed Dec-05 if untouched',
            bytes: 0,
          },
          {
            kind: 'container',
            agent: '',
            name: 'agentlab-hub-test-3',
            outcome: 'cleaned',
            why: "a check's, finished 9 h ago",
            bytes: 0,
          },
          {
            kind: 'volume',
            agent: '',
            name: 'agentlab-check-tests-812-4410',
            outcome: 'cleaned',
            why: "a check's, nothing uses it",
            bytes: 0,
          },
          {
            kind: 'files',
            agent: 'admin',
            name: '14 node_modules and Python environments',
            outcome: 'cleaned',
            why: 'in scratch folders untouched 7 days',
            bytes: 1.6e9,
          },
          {
            kind: 'files',
            agent: 'sara',
            name: 'package caches',
            outcome: 'cleaned',
            why: 'npm, pnpm, pip, uv and build caches',
            bytes: 0,
          },
        ],
      },
      { at: NOW_MS - 13 * HOUR_MS, took: 51 * SECOND_MS, dry: false, why: 'scheduled', freed: 3e8, items: [] },
    ],
  };
  manageAsked: { by: string; job: Manage }[] = [];
  restarted: string[] = [];
  hostAsked: { path: string; body: unknown }[] = [];
  // each person's people list in their channels service
  peopleLists: Record<string, PeopleView> = {};
  // each person's channels service (http://channels-<person>:8794): its channels, and each call with the key it came with
  channelStatuses: Record<string, ChannelStatus[]> = {
    [person('admin@example.com')]: [
      {
        id: `${COMPANION}-slack`,
        app: 'slack',
        state: 'live',
        reason: null,
        retries: 0,
        attached: [COMPANION],
        detail: '',
        link: null,
        sinceMs: (NOW - 86400) * 1000,
        graceUntilMs: 0,
        workspace: 'https://example.slack.com/',
        features: [],
      },
    ],
  };
  // what its owner set for each companion's attachments (the service keeps these)
  channelSettings: Record<string, ChannelSetting[]> = {};
  channelsAsked: { person: string; path: string; body: unknown; key: string }[] = [];
  // Docket
  docketNeeds: Record<string, Partial<Output<typeof docket.needs>>> = {};
  docketAsked: { method: string; url: string; headers: Record<string, string>; body: string }[] = [];
  docketNeedsAsked = 0; // Home's counts, asked
  accountsKeys: [string, string][] = []; // each call on an agent's Accounts app: the agent and the key it carried
  modelSettings: Record<string, ModelSettings> = {}; // each agent's saved model settings (Token efficiency mode on by default)
  keepalive: Record<string, boolean> = {}; // whether each agent keeps its usage windows running (off by default)
  docketListeners: string[] = []; // which of Docket's listeners each call reached

  onboarding(agent: string): Page['onboarding'] {
    const signed = { claude: true, codex: agent === 'admin' };
    const ready = signed.claude || signed.codex;
    return {
      done: ready && this.onboarded.has(agent),
      ready,
      steps: [
        { id: 'claude', done: signed.claude, optional: false },
        { id: 'codex', done: signed.codex, optional: false },
        { id: 'connectors', done: true, optional: true },
        { id: 'github', done: agent === 'admin', optional: true },
      ],
    };
  }

  summary(agent: string): Summary {
    return {
      agent,
      owner: agent === 'lab' ? 'sara@example.com' : `${agent}@example.com`,
      accounts: {
        claude: { signedIn: true, detail: 'Claude Max', active: false },
        codex: { signedIn: agent === 'admin', detail: '', active: false },
        github: { signedIn: agent === 'admin', detail: 'example-admin', active: false },
      },
      connectors: {
        linear: {
          name: 'Linear',
          added: true,
          signedIn: true,
          ...(this.signinLost.has(agent) && { needsSignin: true }),
        },
      },
      onboarded: this.onboarded.has(agent),
      resources: { usedMB: 3100, limitMB: 12288, running: ['bun test'], waiting: [], paused: 0 },
      browserUp: agent === 'admin',
      t3Update: agent === 'lab' ? { installed: '0.1.10', running: '0.1.9', since: NOW - 7 * 3600 } : null,
      t3Connect: this.t3Connect[agent] ?? null,
      toolsHeld: [],
      codeIndex: this.codeIndex[agent] ?? null,
    };
  }

  // The agents whose Linear sign-in the server turned down (their summary says so).
  signinLost = new Set<string>();

  // What an agent reports of T3 Connect in its summary: nothing unless a test sets it.
  t3Connect: Record<string, { on: boolean; allowed: boolean; revoked: number }> = {};

  // The code index an agent reports in its summary: none unless a test sets one (codeIndexTrouble).
  codeIndex: Record<string, CodeIndexHealth> = {};

  // admin: its program missing, so indexing is paused; lab and sara: one project ran out of memory each
  codeIndexTrouble(): void {
    const base = { on: true, projects: 3, building: 0, queued: 0 };
    const oom: CodeIndexHealth = {
      ...base,
      version: '0.12.1',
      indexed: 2,
      notIndexed: 1,
      paused: null,
      attention: { title: '1 project not indexed', detail: 'Open Sign-ins to see which and why' },
    };
    this.codeIndex = {
      admin: {
        ...base,
        version: null,
        indexed: 0,
        notIndexed: 0,
        paused: 'the code index (codebase-memory-mcp) is not installed at /usr/local/bin/codebase-memory-mcp',
        attention: { title: 'code index paused', detail: 'the code index is missing; agentctl update reinstalls it' },
      },
      lab: oom,
      sara: oom,
    };
  }

  // admin: two Claude accounts (one in use, one near its limit) and a Codex one needing a new sign-in
  pool(agent: string): Page['pool'] {
    const soon = Date.now() / 1000 + 2 * 3600;
    const accountsList: Page['pool']['accounts'] = [
      {
        name: 'work@example.com',
        provider: 'claude',
        disabled: false,
        current: true,
        problem: '',
        resting: '',
        windows: [
          { label: '5 hours', used: 42, resetsAt: soon },
          { label: 'Week', used: 61.5, resetsAt: soon + 3 * 86400 },
        ],
      },
      {
        name: 'side@example.com',
        provider: 'claude',
        disabled: false,
        current: false,
        problem: '',
        resting: 'near its 5-hour limit',
        windows: [{ label: '5 hours', used: 98, resetsAt: soon }],
      },
      {
        name: 'me@example.com',
        provider: 'codex',
        disabled: false,
        current: false,
        problem: 'Upstream rejected its refresh token. Sign in again.',
        resting: '',
        windows: [],
      },
    ];
    return {
      running: agent === 'admin',
      routes: { claude: agent === 'admin', codex: false },
      accounts: agent === 'admin' ? accountsList : [],
      flows: [flow('pool-claude', 'Claude', false), flow('pool-codex', 'Codex', false)],
    };
  }

  page(agent: string): Page {
    return {
      agent,
      owner: agent === 'lab' ? 'sara@example.com' : `${agent}@example.com`,
      notice: '',
      keys: [{ label: 'Ctrl+C', value: 'stop' }],
      ai: [flow('claude', 'Claude'), flow('codex', 'Codex', agent === 'admin')],
      github: { ...flow('github', 'GitHub', agent === 'admin'), mcpReady: true },
      tools: [],
      connectors: [
        { key: 'linear', name: 'Linear', what: 'Issues', added: true, custom: false, ready: true },
        { key: 'notion', name: 'Notion', what: 'Docs', added: false, custom: false, ready: false },
      ],
      pool: this.pool(agent),
      devices: this.devices[agent] ?? [],
      onboarding: this.onboarding(agent),
      env: { EXAMPLE_TOKEN: { masked: 'exa…', length: 20 } },
      browserUp: agent === 'admin',
      codeMode: false,
      claudeaiConnectors: false,
      codeIndex:
        agent === 'admin'
          ? { on: true, detail: 'Indexing is paused', paused: `${MISSING}. ${FIX}`, notIndexed: [] }
          : {
              on: true,
              detail: '2 projects indexed',
              notIndexed: [{ name: 'django', why: 'Ran out of memory while indexing; tries again tonight' }],
              updated: Date.now() / 1000 - 240,
            },
    };
  }

  private readonly agentApps = new Map<string, FastifyInstance>();
  private readonly companionApps = new Map<string, FastifyInstance>();
  private readonly channelsApps = new Map<string, FastifyInstance>();
  private hostApp: FastifyInstance | undefined;
  private docketApp: FastifyInstance | undefined;
  private barkApp: FastifyInstance | undefined;

  // The T3 an agent's Accounts app reads: one a test set, else the example data's.
  private t3Of(agent: string): { db: string; environment: string } {
    const set = this.t3[agent];
    if (set) return set;
    const userdata = join(this.agentsRoot, agent, 'home', '.t3', 'userdata');
    let environment = '';
    try {
      environment = readFileSync(join(userdata, 'environment-id'), 'utf8').trim();
    } catch {
      // T3 has no environment id yet
    }
    return { db: join(userdata, 'statev2.sqlite'), environment };
  }

  // The QA kits as an agent reports them: one made, one repository without.
  private qaKits(): QaKits {
    const tools = [{ file: 'up.sh', what: 'Starts the app and its database' }];
    return {
      repos: [
        {
          repo: 'example/shop',
          reviews: 12,
          kit: { made: Date.now() - 48 * HOUR_MS, reviews: 12, upSeconds: 61, tools },
          run: null,
        },
        { repo: 'example/a-repository-with-a-long-name', reviews: 0, kit: null, run: null },
      ],
    };
  }

  // The usage window pings as an agent reports them: Claude not pinged yet, Codex pinged a while ago.
  private keepaliveView(agent: string): KeepaliveView {
    const enabled = this.keepalive[agent] ?? false;
    const now = Date.now();
    return {
      enabled,
      providers: [
        {
          instance: 'claudeAgent',
          driver: 'claudeAgent',
          model: 'claude-haiku-5-5',
          last: null,
          next: enabled ? now : null,
          signedIn: true,
          tries: 0,
        },
        {
          instance: 'codex',
          driver: 'codex',
          model: 'gpt-daybreak-red-latest',
          last: enabled ? { at: now - 12 * 60_000, ok: true, reason: null } : null,
          next: enabled ? now + 4.8 * 3600_000 : null,
          signedIn: true,
          tries: 0,
        },
      ],
    };
  }

  private agentApp(agent: string): FastifyInstance {
    const made = this.agentApps.get(agent);
    if (made) return made;
    const app = Fastify();
    useContracts(app);
    app.addHook('onRequest', async (req, reply) => {
      this.accountsKeys.push([agent, String(req.headers[ACCOUNTS_KEY_HEADER] ?? '')]);
      const forced = this.forced[agent];
      if (forced) await reply.code(forced.status).send(forced.body);
    });
    const did = (path: string, body: unknown): void => {
      this.acts.push({ agent, path, body });
    };
    serve(app, accounts.summary, () => Promise.resolve(this.summary(agent)));
    serve(app, accounts.page, () => Promise.resolve(this.page(agent)));
    serve(app, accounts.models, () => Promise.resolve(modelsView(this.modelSettings[agent] ?? DEFAULT_SETTINGS)));
    serve(app, accounts.saveModels, (input) => {
      did('/api/models', input);
      this.modelSettings[agent] = input;
      return Promise.resolve(modelsView(this.modelSettings[agent] ?? DEFAULT_SETTINGS));
    });
    serve(app, accounts.keepalive, () => Promise.resolve(this.keepaliveView(agent)));
    serve(app, accounts.qaKits, () => Promise.resolve(this.qaKits()));
    serve(app, accounts.qaKitAct, (input) => {
      did('/api/qa-kits', input);
      return Promise.resolve({ message: 'Started.' });
    });
    serve(app, accounts.saveKeepalive, (input) => {
      did('/api/keepalive', input);
      this.keepalive[agent] = input.enabled;
      return Promise.resolve(this.keepaliveView(agent));
    });
    serve(app, accounts.onboarding, () => Promise.resolve(this.onboarding(agent)));
    serve(app, accounts.finishOnboarding, () => {
      this.onboarded.add(agent);
      return Promise.resolve(this.onboarding(agent));
    });
    serve(app, accounts.devices, () => Promise.resolve({ devices: this.devices[agent] ?? [] }));
    serve(app, accounts.revokeDevice, (input) => {
      did('/api/devices/revoke', input);
      this.devices[agent] = (this.devices[agent] ?? []).filter((d) => d.id !== input.id);
      return Promise.resolve({ ok: true as const });
    });
    serve(app, accounts.pair, (input) => {
      this.pairBodies.push(input);
      if (input.kind === 'app' && agent !== 'admin') {
        return Promise.resolve({
          available: false as const,
          reason: "The T3 app needs its own address for this agent (pair_domain), which this cluster doesn't have.",
        });
      }
      const at = input.kind === 'browser' ? 'agents.example.com' : `${agent}-t3.example.com`;
      this.t3Credentials.add(`${agent}:example-${input.kind}`);
      return Promise.resolve({
        available: true as const,
        kind: input.kind,
        url: `https://${at}/pair#token=example-${input.kind}`,
        token: `example-${input.kind}`,
        expires: '2030-01-01T00:10:00Z',
        id: 'p1',
      });
    });
    serve(app, accounts.nudges, () => Promise.resolve({ nudges: Object.values(this.nudges[agent] ?? {}) }));
    serve(app, runtime.activity, () => {
      const t3 = this.t3Of(agent);
      const chats = existsSync(t3.db) ? readSync(t3.db, (db) => activity(db, CHECKS)) : NO_CHATS;
      return Promise.resolve(activityToWire({ environment: t3.environment, ...chats }));
    });
    serve(app, runtime.watch, (input) => {
      const t3 = this.t3Of(agent);
      if (!existsSync(t3.db)) throw refuse(502, 'no T3 here');
      return Promise.resolve(readSync(t3.db, (db) => watch(db, input, CHECKS)));
    });
    serve(app, runtime.thread, (input) =>
      Promise.resolve({ issue: this.threadIssues.get(`${agent}:${input.thread}`) ?? null }),
    );
    // T3's browser sign-in as the agent's Accounts app makes it: none for a browser signed in already
    serve(app, accounts.browserSession, (input) => {
      if (this.down.has(`t3:${agent}`)) return Promise.resolve({ cookies: [] });
      const name = `t3_session_3773_${agent}`;
      if (input.cookie.split('; ').some((c) => this.t3Sessions.has(c))) return Promise.resolve({ cookies: [] });
      this.t3Redeemed.push({ agent, credential: 'example-browser', userAgent: input.userAgent, ip: input.ip });
      const value = `${name}=s${this.t3Redeemed.length}`;
      this.t3Sessions.add(value);
      return Promise.resolve({ cookies: [`${value}; Path=/; HttpOnly; SameSite=Lax`] });
    });
    serve(app, accounts.nudgeNow, (input) => {
      const n = this.nudges[agent]?.[input.run];
      if (!n || !['scheduled', 'failed'].includes(n.state)) throw refuse(409, 'nothing is waiting to be nudged there');
      Object.assign(n, { state: 'sent', at: Date.now() / 1000, by: 'hub', tries: n.tries + 1 });
      return Promise.resolve({ ok: true as const });
    });
    serve(app, accounts.nudgeAll, () => {
      const open = Object.values(this.nudges[agent] ?? {}).filter((n) => ['scheduled', 'failed'].includes(n.state));
      const settled = open.filter((n) => this.settled.has(n.run));
      for (const n of settled) Object.assign(n, { state: 'dropped', at: Date.now() / 1000, note: 'settled: archived' });
      const go = open.filter((n) => !this.settled.has(n.run));
      for (const n of go) Object.assign(n, { state: 'sent', at: Date.now() / 1000, by: 'hub', tries: n.tries + 1 });
      return Promise.resolve({
        continued: go.length,
        refused: [],
        settled: settled.map((n) => ({ run: n.run, title: n.title, why: 'archived' })),
      });
    });
    serve(app, accounts.nudgeCancel, (input) => {
      const n = this.nudges[agent]?.[input.run];
      if (!n || !['scheduled', 'failed'].includes(n.state)) throw refuse(409, 'nothing is waiting to be nudged there');
      this.cancelled.set(input.run, n.state);
      Object.assign(n, { state: 'cancelled', at: Date.now() / 1000 });
      return Promise.resolve({ ok: true as const });
    });
    serve(app, accounts.nudgeRestore, (input) => {
      const n = this.nudges[agent]?.[input.run];
      const was = this.cancelled.get(input.run);
      if (n?.state !== 'cancelled' || !was) throw refuse(409, "that nudge isn't cancelled");
      this.cancelled.delete(input.run);
      Object.assign(n, { state: was, at: Date.now() / 1000 });
      return Promise.resolve({ ok: true as const });
    });
    serve(app, accounts.envValue, () => Promise.resolve({ key: 'EXAMPLE_TOKEN', value: 'example-value' }));
    for (const c of [accounts.envSet, accounts.envDelete, accounts.envImport] as const) {
      serve(app, c, (input) => {
        did(c.path, input);
        return Promise.resolve({ errors: [], count: 1 });
      });
    }
    serve(app, accounts.act, (input) => {
      did('/api/act', input);
      if (input.action === 'nope') throw refuse(400, 'Unknown action.');
      return Promise.resolve({ message: '' });
    });
    serve(app, accounts.companions, () => {
      const kept = {
        role: '',
        prompt: '',
        model: 'default' as const,
        tools: [],
        connectors: [],
        color: '#0a84ff',
        created: 1,
      };
      return Promise.resolve({
        companions: [
          { ...kept, id: 'c1', name: 'Scout', handle: 'scout', container: 'scout' },
          { ...kept, id: 'c2', name: 'Reviewer', handle: 'reviewer', container: '' },
        ],
        connectors: [{ name: 'Linear', what: 'Issues' }],
        own: [],
      });
    });
    serve(app, accounts.saveCompanion, (input) => {
      did('/api/companions/save', input);
      return Promise.resolve({
        id: input.id ?? 'c1',
        name: input.name ?? 'Reviewer',
        handle: input.handle ?? 'reviewer',
        role: input.role ?? '',
        prompt: input.prompt ?? '',
        model: 'default' as const,
        tools: [],
        connectors: [],
        color: '',
        container: '',
        created: NOW,
      });
    });
    serve(app, accounts.deleteCompanion, (input) => {
      did('/api/companions/delete', input);
      return Promise.resolve({ ok: true as const });
    });
    serve(app, accounts.setTools, (input) => {
      did('/api/companions/tools', input);
      return Promise.resolve({ ok: true as const });
    });
    serve(app, watchOwner.list, () =>
      Promise.resolve({
        watches: this.watches[agent] ?? [],
        connectors: ['errors', 'logs'],
        group: fakeGroup(this.watches[agent] ?? [], NOW_MS),
        repoHours: { 'acme/api': 12 },
      }),
    );
    serve(app, watchOwner.needs, () => {
      const list = this.watches[agent] ?? [];
      // a batch's one Allow is asked once, by the member that leads it
      const needs = list.filter(
        (w) =>
          w.state === 'needs_you' &&
          w.need &&
          (w.need.kind !== 'confirm' || !w.batch || (w.batch.ready && w.batch.lead)),
      ).length;
      const fixes = list.flatMap((w) => w.hits).filter((h) => h.fix?.state === 'waiting_owner').length;
      return Promise.resolve({ asks: needs + fixes });
    });
    serve(app, watchOwner.start, (input) => {
      did(watchOwner.start.path, input);
      if (!/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|^[\w.-]+\/[\w.-]+#\d+$/.test(input.pr))
        throw refuse(400, 'Give a pull request link or owner/repo#123.');
      return Promise.resolve({ id: 'w-new', repo: 'acme/shop', number: 420, hours: input.hours ?? 4, again: false });
    });
    serve(app, watchOwner.startMany, (input) => {
      did(watchOwner.startMany.path, input);
      const started = input.prs.map((pr, i) => ({
        id: `w-new-${i}`,
        repo: 'acme/shop',
        number: Number(/(\d+)$/.exec(pr)?.[1] ?? 0),
        hours: input.hours ?? 4,
        again: false,
      }));
      return Promise.resolve({ batch: 'batch-1', started, left: [] });
    });
    serve(app, watchOwner.act, (input) => {
      did(watchOwner.act.path, input);
      if (!(this.watches[agent] ?? []).some((w) => w.id === input.id)) throw refuse(404, 'No such watch.');
      const said: Partial<Record<string, string>> = {
        stop: 'Stopped watching #400.',
        merge: 'Merging #415 in 6 s.',
        undo: 'Undone: nothing was merged.',
      };
      return Promise.resolve({ message: said[input.action] ?? 'Done.' });
    });
    serve(app, jobs.list, () => Promise.resolve({ jobs: this.agentJobs[agent] ?? [] }));
    this.jobControls(app, agent, () => this.agentJobs[agent] ?? []);
    for (const c of [jobs.retry, jobs.dismiss]) {
      serve(app, c, (input) => {
        did(c.path, input);
        if (!(this.agentJobs[agent] ?? []).some((j) => j.id === input.id)) throw refuse(404, 'No such job.');
        return Promise.resolve({ ok: true as const });
      });
    }
    this.agentApps.set(agent, app);
    return app;
  }

  // A companion's jobs API and its settings call (its other calls are not faked).
  private companionApp(name: string): FastifyInstance {
    const made = this.companionApps.get(name);
    if (made) return made;
    const app = Fastify();
    useContracts(app);
    serve(app, hubCompanion.settings, async (change) => {
      const done = await patchCompanionSettings(join(this.companionsRoot, name), change);
      if (done.refused) throw refuse(done.refused.status, done.refused.message);
      return { version: done.version ?? 0 };
    });
    serve(app, jobs.list, () => Promise.resolve({ jobs: this.companionJobs[name] ?? [] }));
    this.jobControls(app, `companion:${name}`, () => this.companionJobs[name] ?? []);
    this.companionApps.set(name, app);
    return app;
  }

  // The Jobs page's calls on a stack's queues: each control recorded with the stack it reached and who asked.
  private jobControls(app: FastifyInstance, stack: string, list: () => JobView[]): void {
    const known = (id: string): JobView => {
      const found = list().find((j) => j.id === id);
      if (!found) throw refuse(404, 'That job is gone.');
      return found;
    };
    // what a job wrote with job.log(): a review its steps, most jobs (the code index's) nothing
    const logOf = (j: JobView): string[] =>
      j.name === 'review' ? ['Opened a chat for the review', 'Waiting for the chat to finish'] : [];
    serve(app, jobs.get, (input) => Promise.resolve({ job: known(input.id), log: logOf(known(input.id)) }));
    serve(app, jobs.queues, () =>
      Promise.resolve({
        queues: [...new Set(list().map((j) => j.queue))].map((name) => ({
          name,
          paused: false,
          counts: {},
          audit: [],
        })),
        schedules: stack === 'host' ? this.hostSchedules : [],
      }),
    );
    serve(app, jobs.act, (input) => {
      const j = known(input.id);
      if (input.action === 'retry' && j.state !== 'failed') throw refuse(409, 'Only a failed job can be retried.');
      if (input.action === 'cancel') j.state = j.state === 'active' ? 'cancelling' : 'cancelled'; // as the queue shows it
      this.jobActs.push({ stack, call: 'act', input });
      return Promise.resolve({ ok: true as const });
    });
    serve(app, jobs.bulk, (input) => {
      this.jobActs.push({ stack, call: 'bulk', input });
      const ids = new Set(list().map((j) => j.id));
      return Promise.resolve({
        results: input.jobs.map((r) => ({
          ...r,
          ok: ids.has(r.id),
          ...(ids.has(r.id) ? {} : { error: 'That job is gone.' }),
        })),
      });
    });
    for (const c of [jobs.queue, jobs.schedule]) {
      serve(app, c, (input) => {
        this.jobActs.push({ stack, call: c.path, input });
        return Promise.resolve({ ok: true as const });
      });
    }
  }

  private channelsService(person: string): FastifyInstance {
    const made = this.channelsApps.get(person);
    if (made) return made;
    const app = Fastify();
    useContracts(app);
    const asked = (path: string, body: unknown, auth: unknown): void => {
      this.channelsAsked.push({
        person,
        path,
        body,
        key: (typeof auth === 'string' ? auth : '').replace(/^Bearer /, ''),
      });
    };
    const statusOf = (channel: string): ChannelStatus => {
      const found = (this.channelStatuses[person] ?? []).find((s) => s.id === channel);
      if (!found) throw refuse(404, `no channel ${channel}`);
      return found;
    };
    serve(app, channels.list, (input, req) => {
      asked(channels.list.path, input, req.headers.authorization);
      return Promise.resolve(this.channelStatuses[person] ?? []);
    });
    serve(app, channels.settings, (input, req) => {
      asked(channels.settings.path, input, req.headers.authorization);
      return Promise.resolve(this.channelSettings[person] ?? []);
    });
    serve(app, channels.setting, (input, req) => {
      asked(channels.setting.path, input, req.headers.authorization);
      const mine = (this.channelSettings[person] ?? []).filter((s) => s.companion === input.companion);
      const why = refusalOf(mine, input.app, input.change);
      if (why) throw refuse(409, why);
      for (const s of mine) {
        if (input.change.set === 'home') s.home = s.app === input.app;
        else if (s.app !== input.app) continue;
        else if (input.change.set === 'paused') s.paused = input.change.paused;
        else s.features[input.change.key] = input.change.value;
      }
      return Promise.resolve({ ok: true as const });
    });
    serve(app, channels.control, (input, req) => {
      asked(channels.control.path, input, req.headers.authorization);
      const s = statusOf(input.channel);
      s.state = input.event === 'PAUSE' ? 'paused' : 'connecting';
      return Promise.resolve(s);
    });
    serve(app, channels.link, (input, req) => {
      asked(channels.link.path, input, req.headers.authorization);
      statusOf(input.channel);
      return Promise.resolve({ ok: true as const });
    });
    serve(app, peopleCalls.list, (input, req) => {
      asked(peopleCalls.list.path, input, req.headers.authorization);
      return Promise.resolve(this.peopleLists[person] ?? { people: [], found: [], suggestions: [], ambiguous: 0 });
    });
    serve(app, peopleCalls.act, (input, req) => {
      asked(peopleCalls.act.path, input, req.headers.authorization);
      return Promise.resolve({ ok: true as const });
    });
    this.channelsApps.set(person, app);
    return app;
  }

  private host(): FastifyInstance {
    if (this.hostApp) return this.hostApp;
    const app = Fastify();
    useContracts(app);
    const asked = (path: string, body: unknown): void => {
      this.hostAsked.push({ path, body });
    };
    let n = 0;
    const ref = (): { queue: string; id: string } => ({ queue: 'host', id: `job-${++n}` });
    serve(app, host.health, () => Promise.resolve({ ok: true as const, checkedAt: this.usage.at }));
    serve(app, host.containers, () =>
      Promise.resolve({ at: this.usage.at, items: this.containers, stacks: [] as { id: string; uuid: string }[] }),
    );
    serve(app, host.usage, () => Promise.resolve(this.usage));
    serve(app, host.events, (input) => Promise.resolve({ events: this.events.slice(0, input.limit ?? 1000) }));
    serve(app, host.held, () => Promise.resolve({ held: this.hostHeld, run: this.hostRun }));
    serve(app, host.restart, (input) => {
      this.restarted.push(input.container);
      return Promise.resolve({ ok: true, message: 'Restarting.' });
    });
    serve(app, host.logs, (input) =>
      Promise.resolve({
        text: `2026-11-02T10:00:00Z ${input.container} started\n2026-11-02T10:00:01Z ${input.container} ready\n`,
        at: Date.now(), // read now, as the host reads them: the web app waits for lines newer than its ask
      }),
    );
    serve(app, host.manage, (input) => {
      this.manageAsked.push(input);
      return Promise.resolve(ref());
    });
    serve(app, host.convert, (input) => {
      asked(host.convert.path, input);
      return Promise.resolve(ref());
    });
    serve(app, host.rescan, (input) => {
      asked(host.rescan.path, input);
      return Promise.resolve({ ok: true as const });
    });
    serve(app, host.peek, () => Promise.resolve({ peek: null }));
    serve(app, host.jobLog, () =>
      Promise.resolve({ text: 'Pulling the new images\nRecreating the hub\nThe hub is healthy\n' }),
    );
    serve(app, host.schedules, () =>
      Promise.resolve({ schedules: [{ name: 'janitor' as const, pattern: '0 4,16 * * *', next: null }] }),
    );
    serve(app, host.runNow, (input) => {
      asked(host.runNow.path, input);
      return Promise.resolve(ref());
    });
    serve(app, host.t3Frontend, () => Promise.resolve(this.t3Frontend));
    serve(app, host.t3FrontendBuild, (input) => {
      asked(host.t3FrontendBuild.path, input);
      return Promise.resolve(ref());
    });
    serve(app, host.cleanup, () => Promise.resolve(this.cleanupLog));
    serve(app, host.cleanupPreview, (input) => {
      asked(host.cleanupPreview.path, input);
      return Promise.resolve(ref());
    });
    serve(app, jobs.list, () => Promise.resolve({ jobs: this.hostJobs }));
    this.jobControls(app, 'host', () => this.hostJobs);
    for (const c of [jobs.retry, jobs.dismiss]) {
      serve(app, c, (input) => {
        asked(c.path, input);
        return Promise.resolve({ ok: true as const });
      });
    }
    this.hostApp = app;
    return app;
  }

  private barkServer(): FastifyInstance {
    if (this.barkApp) return this.barkApp;
    const app = Fastify();
    app.get('/ping', () => ({ code: 200, message: 'pong' }));
    // bark-server v2.4.0's answers: a key without a token is "device token invalid", on a check and on a push
    app.get('/register/:key', (req, reply) => {
      const { key } = req.params as { key: string };
      if (this.barkKeys.has(key)) return { code: 200, message: 'success' };
      const message = this.barkTokenless.has(key)
        ? 'device token invalid'
        : `failed to get [${key}] device token from database`;
      return reply.code(400).send({ code: 400, message });
    });
    app.post('/push', (req, reply) => {
      const body = req.body as Record<string, unknown>;
      this.barkPushes.push(body);
      if (this.barkTokenless.has(String(body['device_key'])))
        return reply.code(400).send({ code: 400, message: 'failed to get device token: device token invalid' });
      return reply.code(this.barkAnswer.status).send(this.barkAnswer.body);
    });
    this.barkApp = app;
    return app;
  }

  private docketService(): FastifyInstance {
    if (this.docketApp) return this.docketApp;
    const app = Fastify();
    useContracts(app);
    serve(app, docket.needs, (_input, req) => {
      const who = String(req.headers['x-agentlab-user'] ?? '').toLowerCase();
      this.docketNeedsAsked++;
      return Promise.resolve({
        asks: [],
        unread: 0,
        notices: [],
        failed: [],
        stuck: [],
        resumes: [],
        ...this.docketNeeds[who],
      });
    });
    // a file's bytes with the headers Docket sends one with; an upload's bytes, counted
    app.get('/api/docket/attachment', (_req, reply) =>
      reply
        .code(200)
        .headers({
          'content-type': 'image/png',
          'content-disposition': 'inline; filename="shot.png"',
          'content-security-policy': "default-src 'none'; sandbox",
          'cross-origin-resource-policy': 'same-origin',
          'cache-control': 'private, max-age=31536000, immutable',
          'x-docket-own': 'not forwarded',
        })
        .send(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    );
    app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });
    app.post('/api/docket/upload', { bodyLimit: 16 * 1024 * 1024 }, (req, reply) => {
      const size = Buffer.isBuffer(req.body) ? req.body.length : -1;
      return reply.code(200).send({ type: req.headers['content-type'], size });
    });
    // anything else: echoes what reached it, so a test sees what the hub forwarded
    app.all('/api/docket/*', (req, reply) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
      const body = typeof req.body === 'string' ? req.body : req.body === undefined ? '' : JSON.stringify(req.body);
      this.docketAsked.push({ method: req.method, url: req.url, headers, body });
      // a board answers with its version, as Docket does
      if (req.url.startsWith('/api/docket/board?')) {
        void reply.header('etag', 'W/"v1"');
        if (req.headers['if-none-match'] === 'W/"v1"') return reply.code(304).send();
      }
      return reply.code(200).send({ echo: { method: req.method, url: req.url } });
    });
    this.docketApp = app;
    return app;
  }

  // What reached computers' quick tunnels (agentlab-local's relay), and the tunnels that answer nothing.
  readonly tunnelCalls: { host: string; method: string; path: string; headers: Headers; body: string }[] = [];
  readonly tunnelsDown = new Set<string>();

  // A computer's MCP server behind its tunnel: it answers an initialize with a session and anything else with ok.
  private tunnel(url: URL, init?: RequestInit): Response {
    if (this.tunnelsDown.has(url.host)) throw new TypeError('fetch failed: connection refused');
    const body = init?.body instanceof Uint8Array ? Buffer.from(init.body).toString('utf8') : '';
    this.tunnelCalls.push({
      host: url.host,
      method: init?.method ?? 'GET',
      path: url.pathname,
      headers: new Headers(init?.headers),
      body,
    });
    const asked = body ? (JSON.parse(body) as { id?: number; method?: string }) : {};
    const json =
      asked.method === 'initialize'
        ? { jsonrpc: '2.0', id: asked.id, result: { serverInfo: { name: 'fake-computer' } } }
        : { jsonrpc: '2.0', id: asked.id, result: {} };
    return Response.json(json, { headers: { 'mcp-session-id': 'session-1' } });
  }

  // The fetch the hub is given: each URL to its fake, as a real HTTP exchange would carry it.
  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    let app: FastifyInstance;
    let path = url.pathname + url.search;
    if (url.host === 'agents') {
      const [, agent = '', ...rest] = url.pathname.split('/');
      if (this.down.has(agent)) throw new TypeError('fetch failed: connection refused');
      app = this.agentApp(agent);
      path = `/${rest.join('/')}${url.search}`;
    } else if (
      url.host === 'companions' &&
      url.pathname.split('/')[2] === 'api' &&
      (url.pathname.includes('/api/jobs') || url.pathname.includes('/api/hub/settings'))
    ) {
      const [, name = '', ...rest] = url.pathname.split('/');
      if (this.down.has(`companion:${name}`)) throw new TypeError('fetch failed: connection refused');
      app = this.companionApp(name);
      path = `/${rest.join('/')}${url.search}`;
    } else if (url.host === 'host') {
      if (this.down.has('host-api')) throw new TypeError('fetch failed: no such socket');
      app = this.host();
    } else if (url.hostname.startsWith('channels-')) {
      const person = url.hostname.slice('channels-'.length);
      if (this.down.has(`channels:${person}`)) throw new TypeError('fetch failed: connection refused');
      app = this.channelsService(person);
    } else if (url.hostname.endsWith('.trycloudflare.com')) {
      return this.tunnel(url, init); // an agentlab-local computer's quick tunnel
    } else if (url.host === 'bark') {
      app = this.barkServer();
    } else if (url.host === 'docket' || url.host === DOCKET_PUBLISHED_HOST) {
      if (this.down.has('docket')) throw new TypeError('fetch failed: connection refused');
      this.docketListeners.push(url.host);
      app = this.docketService();
    } else {
      throw new TypeError(`fetch failed: ${url.host} is not one of the fakes`);
    }
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const body = init?.body;
    const payload =
      body === undefined || body === null
        ? undefined
        : typeof body === 'string'
          ? body
          : body instanceof Uint8Array
            ? Buffer.from(body)
            : String(body as never);
    const res = await app.inject({
      method: (init?.method ?? 'GET') as 'GET',
      url: path,
      headers,
      ...(payload === undefined ? {} : { payload }),
    });
    const out = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') out.set(k, v);
    return new Response(res.rawPayload, { status: res.statusCode, headers: out });
  }) as typeof fetch;
}
