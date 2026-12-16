// A companion's page and its tabs: its work (tasks, cases, ledgers), pull requests, polls, settings, secrets, routing.
import { isDownish } from '@agentlab/core/channel-rules';
import { appOfId } from '@agentlab/core/chat-apps';
import { PullOutcome } from '@agentlab/core/hub-companions';
import type { Heartbeat } from '@agentlab/platform/companion';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { companions } from '@agentlab/platform/cluster';
import { mineCompanion, shown, type Ctx, type View, type ViewServices } from '@/features/display/index.ts';
import {
  TASK_KINDS,
  TASK_OUTCOMES,
  type CaseShow,
  type Task,
  type TaskKind,
  type TaskOutcome,
} from './companion-db.ts';
import { waiting } from '@/features/inbox/index.ts';
import { now } from '@/core/utils/clock.ts';
import { epochMs, text } from '@/core/utils/shapes.ts';
import { digestPreview, keptNotes, teamRows, vacationCounts, vacationInfo, vacationRows } from './vacation.ts';
import type { AppLink, Companion } from './view.ts';
import { listensOn } from '@/features/channels/index.ts';

type Json = Record<string, unknown>;

export const LEDGER_SHOWN = 40; // the newest tasks the companion page carries whole (open ones always)
const OPEN = new Set(['working', 'waiting', 'paused']);
const BUSY = new Set(['queued', 'working', 'waiting', 'paused']); // paused: a usage limit T3 resumes from on its own
export const OUTCOMES = PullOutcome.options;
export type Outcome = (typeof OUTCOMES)[number];
const CASE_ITEM = [
  'seq',
  'kind',
  'state',
  'at',
  'to',
  'label',
  'text',
  'files',
  'private',
  'note',
  'action',
  'details',
  'side',
  'question',
  'where',
  'app',
  'attachments',
  'history',
];

// Where a PR stands, one answer each: the page counts, filters and words its verdict by it.
export function outcome(p: Json): Outcome {
  const r = p['review'] as Json | null | undefined;
  if (!r) return p['draft'] ? 'draft' : 'unreviewed';
  if (BUSY.has(String(r['status']))) return 'reviewing';
  if (r['status'] !== 'done') return 'failed';
  const c = (r['counts'] ?? {}) as Record<string, number | undefined>;
  if (c['blocking'] || c['open_blocking']) return 'blocking';
  return c['findings'] || c['open'] ? 'findings' : 'clean';
}

// A companion's PR reviews at a glance: outcome counts and the batch under way; null when it reviews none.
export function reviewSummary(c: Companion): Json | null {
  const pulls = c.pulls;
  if (!pulls.length) return null;
  const counts: Record<string, number> = {};
  for (const p of pulls) counts[outcome(p)] = (counts[outcome(p)] ?? 0) + 1;
  const run = pulls
    .map((p) => [(p['review'] as Json | null | undefined)?.['run'] as Json | undefined, p] as const)
    .filter((x): x is readonly [Json, Json] => Boolean(x[0]))
    .sort((a, b) => Number(a[0]['n']) - Number(b[0]['n']));
  const going = run.find(
    ([r, p]) => !r['done'] && ['working', 'waiting'].includes(String((p['review'] as Json)['status'])),
  );
  return {
    name: c.name,
    display: c.display,
    profile: c.profile,
    open: pulls.length,
    counts,
    batch:
      run.length > 1
        ? {
            of: run.length,
            done: run.filter(([r]) => r['done']).length,
            now: going ? { number: going[1]['number'], title: going[1]['title'] } : null,
          }
        : null,
  };
}

// A ledger item as the Cases tab shows it; the chat app's ids stay behind.
function caseItem(it: Json): Json {
  const out: Json = {};
  for (const k of CASE_ITEM) {
    const v = it[k];
    if (v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0)) out[k] = v;
  }
  out['history'] = ((it['history'] ?? []) as unknown[][]).map((h) => [h[0], h[1]]);
  return out;
}

const SLACK_CHANNEL = /\/archives\/([A-Z0-9]+)\//;

// Where someone asked, from the link to their message: '#ask-tech', 'a DM' or '' (unknown, or not Slack). An errand's
// own thread is in your DM, so its place is only ever this.
export function askedIn(source: string, names: Map<string, string>): string {
  const ch = SLACK_CHANNEL.exec(source)?.[1];
  if (!ch) return '';
  if (ch.startsWith('D')) return 'a DM';
  const name = names.get(ch);
  if (name !== undefined) return `#${name}`;
  return ch.startsWith('C') ? 'a channel' : 'a group DM';
}

function channelNames(h: ViewServices, name: string): Map<string, string> {
  return new Map((h.companions.channels(name) ?? []).map((c) => [c.id, c.name]));
}

// What a team look or a digest did, a line each: the messages it sent, to whom ([] for any other conversation).
export function didLines(task: Pick<Task, 'view' | 'items'>): string[] {
  if (task.view.kind !== 'team_look' && task.view.kind !== 'digest') return [];
  return task.items.flatMap((it) => {
    if (it['kind'] !== 'message' || it['state'] !== 'sent') return [];
    const said = text(it['text']).replace(/\s+/g, ' ').trim();
    return [`${text(it['label']) || text(it['to'])}: ${said.length > 140 ? `${said.slice(0, 139)}…` : said}`];
  });
}

// A task card as the page shows it: times as epoch ms, its T3 link, who and where, its ledger and route.
function taskView(
  h: ViewServices,
  task: Task,
  profile: string,
  pollOf: Map<string, string>,
  names: Map<string, string>,
): Json {
  const {
    party,
    phase,
    case_link,
    project,
    route_by,
    route_why,
    started,
    ended,
    resumes_at,
    started_by,
    via,
    approved_by,
    ...rest
  } = task;
  return {
    ...rest,
    where: askedIn(task.source, names),
    startedAt: epochMs(started),
    endedAt: epochMs(ended) || null,
    resumesAt: resumes_at ? Number(resumes_at) : null,
    t3: task.thread ? h.t3.threadLink(profile, task.thread) : '',
    // who it is with and where it stands, and its ledger: every message in and out
    party: party || 'owner',
    phase,
    caseLink: case_link,
    items: task.items.map(caseItem),
    // where its T3 chat started and why
    route: project ? { project, by: route_by, why: route_why } : null,
    // the audit: who started it, how, who approved it
    startedBy: started_by,
    via,
    approvedBy: approved_by,
    poll: pollOf.get(task.id) ?? null,
    did: didLines(task),
  };
}

// An older closed task without its ledger: its last item (when it last moved) and `brief`.
function brief(t: Json): Json {
  return { ...t, conversation: [], items: (t['items'] as Json[]).slice(-1), brief: true };
}

// The pictures the chat app has, for the case views: people by name (its people list, else their saved lines), the
// companion's own icon and the owner's (the newest saved lines'); '' where none.
export function faces(people: { name: string; avatar?: string }[], tasks: { conversation: Json[] }[]): Json {
  const byName: Record<string, string> = {};
  let companion = '';
  let owner = '';
  for (const t of tasks) {
    for (const line of t.conversation.toReversed()) {
      const url = text(line['avatar']);
      const kind = line['kind'];
      if (url && kind === 'companion') companion ||= url;
      else if (url && kind === 'owner') owner ||= url;
      else if (url && kind === 'person') {
        const who = text(line['who']);
        if (!Object.hasOwn(byName, who)) byName[who] = url;
      }
    }
  }
  for (const p of people) if (p.avatar) byName[p.name] = p.avatar;
  return { people: byName, companion, owner };
}

export function health(hb: Heartbeat, appLinks: Pick<AppLink, 'name' | 'state'>[]): Json {
  return {
    connected: hb.connected ?? null, // to all its chat apps (false when any one is down)
    down: appLinks.filter((a) => isDownish(a.state)).map((a) => a.name), // which of them, by their channel state
    workspace: hb.workspace ?? '',
    channels: (hb.channels ?? []).length,
    people: (hb.people ?? []).length,
    agentUp: hb.agent_up ?? null, // reaches the agent's T3 (null: a companion too old to say)
  };
}

export function companionPage(v: View, name: string): Json {
  const h = v.services;
  const c = h.companions.companion(name, true);
  const settings = h.companions.settings(name);
  const pollOf = new Map(c.polls.map((p) => [String(p['task']), String(p['id'])]));
  const names = channelNames(h, name);
  const tasks = c.tasks
    .map((t) => taskView(h, t, c.profile, pollOf, names))
    .map((t, i) => (i < LEDGER_SHOWN || OPEN.has(String(t['status'])) ? t : brief(t)));
  const hb = c.heartbeat;
  const modeSetting = settings.find(([f]) => f.key === 'mode');
  const mode = modeSetting
    ? (modeSetting[0].options?.find((o) => o.value === modeSetting[1])?.label ?? modeSetting[1])
    : (hb.mode ?? '');
  const db = h.companions.db(name);
  const sent = c.sent;
  const mine = mineCompanion(v.ctx, name);
  const out: Json = {
    name,
    app: c.app,
    apps: c.apps,
    display: c.display,
    problem: c.problem,
    profile: c.profile,
    state: c.state,
    needsYou: waiting(v.ctx, c), // the menu's count for it: tasks and requests waiting on the owner
    since: hb.since ?? null,
    seen: hb.at ?? null,
    mode,
    templateUpdate: c.template_update,
    tasks,
    caseCounts: db.cases('all', 0).counts, // counted, not loaded
    taskCount: db.tasks('all', 'any', undefined, 0, 0).total, // all of them, not `tasks`' window
    events: c.events.slice(0, 200),
    sentThisWeek: sent.filter((e) => now() - e.at < 7 * DAY_MS),
    mine,
    vacation: vacationInfo(settings, c.apps, mine, hb.zone ?? 'UTC'),
  };
  if (!out['mine']) {
    // an admin checking on someone else's companion: its health and counts, not its work
    return { ...out, tasks: [], events: [], sentThisWeek: [], health: health(hb, c.apps) };
  }
  out['listensOn'] = listensOn(v, name);
  if (shown(v.ctx, 'companion.delivered')) out['delivered'] = sent;
  if (shown(v.ctx, 'companion.polls')) out['polls'] = c.polls;
  if (shown(v.ctx, 'companion.pulls') && hb.github) {
    const byId = new Map(tasks.map((t) => [String(t['id']), t]));
    const items = c.pulls.map((p) => {
      const review = p['review'] as Json | null | undefined;
      const reviewed = review ? byId.get(String(review['task'])) : undefined;
      const shownReview = reviewed && review ? { ...review, t3: reviewed['t3'], slack: reviewed['slack'] } : review;
      return { ...p, review: shownReview, outcome: outcome(p) };
    });
    const me = settings.find(([f]) => f.key === 'github_user')?.[1];
    out['pulls'] = { github: hb.github, me: typeof me === 'string' ? me : '', items };
  }
  if (shown(v.ctx, 'companion.approvals') && mineCompanion(v.ctx, name)) out['decisions'] = db.decisions(); // theirs
  out['faces'] = faces(hb.people ?? [], c.tasks);
  if (shown(v.ctx, 'companion.ask') && hb.channels !== undefined) out['channels'] = hb.channels;
  out['health'] = health(hb, c.apps);
  if (shown(v.ctx, 'companion.settings')) {
    const people = (hb.people ?? []).map((p) => ({ value: p.id, label: p.name, avatar: p.avatar || '' }));
    out['settings'] = settings.map(([f, value]) => ({
      ...f,
      value,
      ...(f.type === 'people' || f.type === 'links' ? { options: people } : {}),
      // whose each person is (their app, '' for none), so the web app groups them without reading id shapes
      ...(f.type === 'people'
        ? { app_of: appsOf([...(Array.isArray(value) ? (value as unknown[]) : []), ...people.map((p) => p.value)]) }
        : {}),
    }));
  }
  return out;
}

// Vacation mode's page: the switch and what came in while it was on, newest first (its owner's: the hub never shows
// another person's).
export function companionVacation(v: View, name: string): Json {
  const c = v.services.companions.companion(name, true);
  const info = vacationInfo(v.services.companions.settings(name), c.apps, true, c.heartbeat.zone ?? 'UTC') ?? {
    on: false,
    until: null,
    day: '',
  };
  const rows = vacationRows(c.vacation);
  const team = teamRows(c.vacation);
  return {
    vacation: info,
    rows,
    counts: vacationCounts(rows),
    team,
    digest: digestPreview(team, now()),
    notes: keptNotes(c.vacation),
  };
}

// A page of the companion's cases (needs you, open or all, newest first) and every filter's count.
export function companionCases(v: View, name: string, show: string, limit: number): Json {
  const f: CaseShow = show === 'you' ? 'you' : show === 'open' ? 'open' : 'all';
  const page = v.services.companions.db(name).cases(f, limit);
  const profile = companions(v.ctx.cluster).get(name) ?? '';
  const names = channelNames(v.services, name);
  const cases = page.cases.map((c) => {
    const { open, ...task } = c;
    return { ...taskView(v.services, task, profile, new Map(), names), open, needsYou: c.needs_you };
  });
  return { counts: page.counts, total: page.total, cases };
}

// A page of the companion's tasks under History's filters (who: '*' anyone, 'me' you, '@Name' a person), and every
// filter's count over all its tasks. Its tasks come brief: …/tasks/:id has the rest.
export function companionTasks(
  v: View,
  name: string,
  kind: string,
  out: string,
  who: string,
  page: number,
  limit: number,
  words = '',
): Json {
  const k: TaskKind = (TASK_KINDS as readonly string[]).includes(kind) ? (kind as TaskKind) : 'all';
  const o: TaskOutcome = (TASK_OUTCOMES as readonly string[]).includes(out) ? (out as TaskOutcome) : 'any';
  const asker = who === 'me' ? '' : who.startsWith('@') ? who.slice(1) : undefined;
  const found = v.services.companions.db(name).tasks(k, o, asker, page, limit, words);
  const profile = companions(v.ctx.cluster).get(name) ?? '';
  const names = channelNames(v.services, name);
  const tasks = found.tasks.map((t) => ({ ...taskView(v.services, t, profile, new Map(), names), brief: true }));
  return { counts: found.counts, total: found.total, page: found.page, tasks };
}

// One task as the companion page shows it, with its whole ledger and conversation; undefined when there is none.
export function companionTask(v: View, name: string, id: string): Json | undefined {
  const found = v.services.companions.db(name).task(id);
  if (!found) return undefined;
  const [task, polls] = found;
  const polled = new Map(polls.map((p) => [String(p['task']), String(p['id'])]));
  const shown = taskView(
    v.services,
    task,
    companions(v.ctx.cluster).get(name) ?? '',
    polled,
    channelNames(v.services, name),
  );
  const db = v.services.companions.db(name);
  const trace = task.kind === 'review' ? db.trace(id) : undefined;
  const chat = db.chatSteps(id); // what the chat state manager did to its T3 chat, for any kind of case
  return { ...shown, ...(trace ? { trace } : {}), ...(chat.length ? { chat } : {}) };
}

// The companion's own secrets that its owner sets, by group (secrets-map.json: what each connects it to; one in no
// group, the agent bridge key agentctl makes, isn't on its page: admins still find it under Secrets).
export function companionSecrets(h: ViewServices, name: string): Json {
  const prefix = `companions/${name}/`;
  const groups = h.secrets.companionGroups();
  const known = h.secrets.secretsMap();
  const items = h.secrets
    .all()
    .filter((s) => s.name.startsWith(prefix) && Object.hasOwn(groups, s.name.slice(prefix.length)));
  const present = new Set(items.map((s) => s.name));
  const missing = Object.entries(known)
    .filter(([n]) => n.startsWith(prefix) && !present.has(n) && Object.hasOwn(groups, n.slice(prefix.length)))
    .map(([n, info]) => ({
      name: n,
      label: info.label ?? '',
      about: info.about ?? '',
      how: info.how ?? '',
      modified: undefined,
    }));
  const row = (
    s: { name: string; label: string; about: string; how: string; modified?: number | undefined },
    isSet: boolean,
  ): Json => {
    const file = s.name.slice(prefix.length);
    return {
      name: s.name,
      label: s.label,
      about: s.about,
      how: s.how,
      modified: s.modified ?? null,
      file,
      set: isSet,
      group: groups[file],
      required: Boolean(known[s.name]?.required), // an optional one missing stops nothing
    };
  };
  return { items: [...items.map((s) => row(s, true)), ...missing.map((m) => row(m, false))] };
}

export function companionLogs(h: ViewServices, name: string): Json {
  return h.companions.logTail(name);
}

export type { Ctx };

// Each person id's app; an id no app owns was always shown as Slack's.
function appsOf(ids: unknown[]): Record<string, string> {
  return Object.fromEntries(ids.map((id) => [String(id), appOfId(String(id)) ?? 'slack']));
}
