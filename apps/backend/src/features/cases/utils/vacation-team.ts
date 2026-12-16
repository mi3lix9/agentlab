// Vacation mode's team watch: while the owner is away, the companion looks at the work of the people they named (their
// Linear issues, through the agent's Docket tools, and their GitHub pull requests) and reminds a teammate, as itself, of what
// the owner said matters. A look is a quiet chat of the agent's (no progress in Slack); what it wants said goes through the
// outbox like anything else, and here the built-in limits are checked again in code whatever the agent wrote: only in the
// teammate's working hours (their zone, their weekend, the hours their activity shows), one message a day (what is for one
// teammate in a look is joined into that one), no repeats, nothing they snoozed. The agent judges from what it sees
// whether someone is moving; the code only caps. What it did is told to the owner in the daily digest.
//
// Slack-only (the people are the owner's Slack team): routing.ts and vacation.tick call it for Slack alone.
import {
  NUDGE_MAX_CHARS,
  TEAM_EVENTS,
  NUDGE_REPEAT_DAYS,
  TEAM_RUN_GAP_MS,
  VACATION_MATTERS,
  VACATION_ROUTES,
  VACATION_TEAM,
  VACATION_TEAM_VIA,
  dayWord,
  nudgeRefusal,
  nudgeSent,
  nudgeText,
  seenActive,
  snoozeDays,
  trimLedger,
  validZone,
  working,
  zoneOf,
} from '@agentlab/core/vacation-rules';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { briefs } from '@/features/briefs/index.ts';
import { aimAt, chat, send, slack } from '@/features/channels/index.ts';
import { conversations } from '@/features/conversations/index.ts';
import { COMP, config, log, ownerIn } from '@/core/companion-config.ts';
import { notices } from '@/features/outbox/index.ts';
import { chatState } from '@/features/chat-state/index.ts';
import { projects } from '@/features/chats/index.ts';
import { active, event, record, untilDay } from './vacation-reply.ts';
import {
  attachments,
  key,
  keyOf,
  ledger,
  machine,
  newTask,
  save,
  state,
  taskOf,
  tasking as tasks,
  type Item,
  type Message,
  type Task,
  type VacationRecord,
} from '@/features/tasks/index.ts';
import { firstSentence } from '@agentlab/platform/chat/text';
import { errorText } from '@agentlab/platform/utils/text';

export const isTeam = (task: Task): boolean => task.audit?.via === VACATION_TEAM_VIA;

// The lines of what earlier looks reported that a look is shown, so it tells only what is new.
const REPORTED_SHOWN = 30;
// The most a day keeps of what the digest is written from.
const REPORT_KEPT = 60;
const REMINDED_KEPT = 40;

type TeamRecord = NonNullable<VacationRecord['team']>;

// What the watch remembers (a TeamLedger and the run's own bookkeeping).
export function team(): TeamRecord {
  const rec = record();
  rec.team ??= {
    sent: {},
    days: {},
    snoozed: {},
    zones: {},
    activity: {},
    lastRun: 0,
    running: '',
    seen: [],
    report: [],
    reminded: [],
  };
  return rec.team;
}

// --- the owner's settings ---------------------------------------------------------------------------------------------

const ids = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v !== '') : [];

// The people on the team (their Slack ids), as saved.
export const members = (): string[] => [...new Set(ids(config.setting(VACATION_TEAM)))];

export const matters = (): string => {
  const v = config.setting(VACATION_MATTERS);
  return typeof v === 'string' ? v.trim() : '';
};

// Who outside the dev team handles what, with their Slack ids, in the person's words.
export const routes = (): string => {
  const v = config.setting(VACATION_ROUTES);
  return typeof v === 'string' ? v.trim() : '';
};

// What the person added in reply to a digest, oldest first: guidance kept next to the goals until the mode ends.
export const notes = (): string[] => (record().notes ?? []).map((n) => n.text);

// The zone of a teammate whose own is not known: the owner's (from their Slack profile), else the host's.
export function fallbackZone(): string {
  const own = team().zones[ownerIn('slack')];
  return validZone(own) ? own : Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// The zones of the owner and the team, as their Slack profiles say (read at each look and before each nudge).
export function learnZones(): void {
  const t = team();
  for (const id of [...members(), ownerIn('slack')]) {
    const tz = slack().member(id)['tz'];
    if (validZone(tz)) t.zones[id] = tz;
  }
}

// Whether it is a working day and hour for the teammate (their zone, their weekend, the hours their activity shows).
export const atWork = (who: string, now: number): boolean =>
  working(zoneOf(team(), who, fallbackZone()), team().activity[who] ?? [], now);

// --- who the team are, as the sources know them ------------------------------------------------------------------------

export interface Member {
  id: string;
  name: string;
  github: string[]; // the GitHub logins linked to them
}

export function memberList(): Member[] {
  const pairs = (config.setting('github_people') ?? []) as { github: string; slack: string }[];
  return members().map((id) => ({
    id,
    name: chat.name(id),
    github: pairs.filter((p) => p.slack === id).map((p) => p.github),
  }));
}

// [the teammate's id, the name they go by, why not] for a message's "to": an id, an @mention, or their name.
export function resolve(to: unknown): [string, string, string] {
  const text = typeof to === 'string' ? to.trim() : '';
  const list = memberList();
  const low = text
    .replace(/^<@|>$/g, '')
    .replace(/^@/, '')
    .toLowerCase();
  if (low === 'report') return ['report', 'the digest', ''];
  const hit = list.find((m) => m.id.toLowerCase() === low || m.name.toLowerCase() === low);
  if (hit) return [hit.id, hit.name, ''];
  const team = list.map((m) => `${m.name} (${m.id})`).join(', ') || 'nobody';
  return ['', '', `"to" is one of the team (${team}), or "report" for the digest; "${text.slice(0, 40)}" is neither`];
}

// --- looking at the team -----------------------------------------------------------------------------------------------

const ago = (iso: string, now: number): string => {
  const days = Math.floor((now - Date.parse(iso)) / DAY_MS);
  return days < 1 ? 'today' : `${days}d ago`;
};

// The open pull requests of the team the companion already knows (it lists them every two minutes), per person, and those
// the last look saw that are not open any more.
export function pullLines(list: readonly Member[], now: number): { open: string[]; gone: string[] } {
  const mine = new Map(list.flatMap((m) => m.github.map((g) => [g.toLowerCase(), m] as const)));
  const open: string[] = [];
  const seen = new Map<string, string>();
  for (const p of state.pulls ?? []) {
    const member = mine.get(p.author.toLowerCase());
    if (!member) continue;
    const who = member.name;
    seenActive(team(), member.id, [Date.parse(p.created), Date.parse(p.updated)]);
    seen.set(p.id, `${p.repo}#${p.number}`);
    open.push(
      `- ${who}: ${p.repo}#${p.number} "${firstSentence(p.title, 80)}"${p.draft ? ' (draft)' : ''}, opened ${ago(p.created, now)}, ` +
        `last update ${ago(p.updated, now)}${p.ci ? `, CI ${p.ci}` : ''} ${p.url}`,
    );
  }
  const t = team();
  const gone = t.seen.filter((id) => !seen.has(id)).map((id) => `- ${id}`);
  t.seen = [...seen.keys()];
  return { open, gone };
}

// Whether the owner's team should be looked at now: vacation mode is on, there is a team, someone is at work, and the last
// look is some hours old.
export function due(now = Date.now()): boolean {
  if (!active(now) || !members().length) return false;
  learnZones();
  const t = team();
  if (t.running) {
    const task = taskOf(t.running);
    if (task && machine.running(task)) return false;
    t.running = '';
    save();
  }
  return now - t.lastRun >= TEAM_RUN_GAP_MS && members().some((id) => atWork(id, now));
}

// One look: a quiet chat of the agent's with the team, the snapshot of their pull requests and the owner's instructions.
export async function start(now = Date.now()): Promise<void> {
  const s = slack();
  const t = team();
  t.lastRun = now; // before anything can fail: a failing start waits for the next gap
  save();
  const list = memberList();
  const owner = s.name(ownerIn('slack'));
  const { open, gone } = pullLines(list, now);
  const recent = Object.entries(t.sent)
    .filter(([, at]) => now - at < NUDGE_REPEAT_DAYS * DAY_MS)
    .map(
      ([k, at]) =>
        `- ${k.replace(/^(\S+) /, (_, id: string) => `${chat.name(id)}: `)} (${ago(new Date(at).toISOString(), now)})`,
    );
  const folder = `team-${now}`;
  const [task, err] = await quietChat(
    'Team watch',
    (outboxFolder) =>
      briefs.vacationTeam({
        owner,
        until: untilDay() ? dayWord(untilDay(), true) : '',
        matters: matters(),
        notes: notes(),
        team: list.map((m) => ({ id: m.id, name: m.name, github: m.github })),
        open,
        gone,
        recent,
        reported: t.report.slice(-REPORTED_SHOWN),
        folder: outboxFolder,
      }),
    folder,
    VACATION_TEAM_VIA,
    'default',
  );
  if (!task) {
    event(TEAM_EVENTS.run, 'Could not look at the team', { detail: err, ok: false });
    return;
  }
  t.running = keyOf(task);
  save();
}

// A quiet chat of the agent's for vacation mode (no progress in Slack): its prompt (written for the outbox folder `folder`),
// the owner's instructions after it, and the task that tracks the turn. Null with why when the chat did not start. The task
// has no thread in the owner's DM yet: it opens when something has to reach them (conversations.openQuiet); until then the task is known
// by its own key.
export async function quietChat(
  title: string,
  prompt: (folder: string) => string,
  folder: string,
  via: string,
  tier: 'default' | 'standard',
): Promise<[Task | null, string]> {
  const dm = conversations.ownerAim({ app: 'slack' }).channel;
  const whereTo = await projects.route('errand');
  const text = prompt(folder) + tasks.instructionsFor(dm, notices.about(dm, 'errand', null, whereTo.project, ''));
  const [tid, err] = await chatState.open(
    { type: 'task', key: key(dm, folder) },
    whereTo.project,
    title,
    text,
    `${via.replace(' ', '-')}-${folder}`,
    tier,
  );
  if (!tid) return [null, err];
  const task = newTask(dm, '', tid, title, folder, '', null, whereTo, {
    key: key(dm, folder),
    audit: tasks.audit(ownerIn('slack'), via),
    party: machine.partyOf(null, null, ownerIn('slack')),
    sending_rules: briefs.sendingFingerprint(),
  });
  machine.beginTurn(task, 'system', 'thread');
  save();
  COMP.event('started', title, { task: keyOf(task), detail: `${via}, while you are away` });
  log.info(`${via} chat started`, tid);
  return [task, ''];
}

// A look ended: the owner hears of it only when there is something to hear (how many reminders were sent, or that it
// failed); a look with nothing to tell has posted nothing at all.
tasks.onTurnEnd(async (task, outcome) => {
  if (!isTeam(task)) return;
  const t = team();
  if (t.running === keyOf(task)) t.running = '';
  const sent = ledger.items(task).filter((i) => i.kind === 'message' && i.state === 'sent' && i.to === 'teammate');
  const held = ledger.items(task).filter((i) => i.to === 'teammate' && i.state === 'refused').length;
  event(TEAM_EVENTS.run, `Looked at the team: ${sent.length} nudge${sent.length === 1 ? '' : 's'}`, {
    task: keyOf(task),
    detail: JSON.stringify({ sent: sent.length, held, outcome }),
    ok: outcome !== 'failed',
  });
  try {
    if (outcome === 'failed') {
      await conversations.tellQuiet(task, {
        topic: 'The team look failed',
        phase: 'failed',
        summary: ':warning: The team look did not finish.',
      });
    } else if (sent.length) {
      await conversations.tellQuiet(task, {
        topic: 'Looked at the team',
        phase: 'done',
        summary:
          `:white_check_mark: Looked at the team: ${sent.length} reminder${sent.length === 1 ? '' : 's'} sent. ` +
          `The exact messages are under Sent on ${config.NAME}'s page in the hub, and who was reminded is in the digest.`,
      });
    }
  } catch (error) {
    log.warn('vacation team: telling the owner failed:', errorText(error));
  }
});

// --- what goes out ----------------------------------------------------------------------------------------------------

// The nudge an agent's item asks for, from what it wrote ("keys", "matters", "urgent" next to "to").
export function nudgeOf(raw: Record<string, unknown>, to: string): NonNullable<Item['nudge']> {
  const n = (typeof raw['nudge'] === 'object' && raw['nudge'] !== null ? raw['nudge'] : raw) as Record<string, unknown>;
  const keys = (Array.isArray(n['keys']) ? n['keys'] : [])
    .filter((k): k is string => typeof k === 'string' && k.trim() !== '')
    .map((k) => k.trim().slice(0, 120))
    .slice(0, 20);
  return {
    to,
    keys,
    matters: typeof n['matters'] === 'string' ? n['matters'].trim().slice(0, 300) : '',
    urgent: typeof n['urgent'] === 'string' ? n['urgent'].trim() : '',
  };
}

// What the agent wrote in one pass with its messages to one teammate joined into one (a teammate gets one a day, so what
// is for them goes together): texts in order, the reminder keys of all, the goals they serve, any urgency. What would make
// it longer than a nudge may be stays a message of its own (and is held by the one-a-day limit, in the record).
export function batch(raw: readonly unknown[], isMessage: (one: Record<string, unknown>) => boolean): unknown[] {
  const merged = new Map<string, Record<string, unknown>>();
  const out: unknown[] = [];
  for (const one of raw) {
    const item =
      typeof one === 'object' && one !== null && !Array.isArray(one) ? (one as Record<string, unknown>) : null;
    const to = item && isMessage(item) ? resolve(item['to'])[0] : '';
    if (!item || !to || to === 'report') {
      out.push(one);
      continue;
    }
    const into = merged.get(to);
    if (!into) {
      const first = nudgeOf(item, to);
      const joined: Record<string, unknown> = {
        ...item,
        keys: first.keys,
        matters: first.matters,
        urgent: first.urgent,
      };
      delete joined['nudge'];
      merged.set(to, joined);
      out.push(joined);
      continue;
    }
    const add = nudgeOf(item, to);
    const text = typeof item['text'] === 'string' ? item['text'].trim() : '';
    const have = typeof into['text'] === 'string' ? into['text'].trim() : '';
    if (!text || `${have}\n\n${text}`.length > NUDGE_MAX_CHARS) {
      out.push(one);
      continue;
    }
    const keys = [...new Set([...(into['keys'] as string[]), ...add.keys])].slice(0, 20);
    const goals = [...new Set([into['matters'] as string, add.matters].filter(Boolean))];
    into['text'] = `${have}\n\n${text}`;
    into['keys'] = keys;
    into['matters'] = goals.join(' · ').slice(0, 300);
    into['urgent'] ||= add.urgent;
  }
  return out;
}

// A message to a teammate: sent when the owner's rules allow it now, else refused with why. The agent's own opinion of it
// counts for nothing here.
export async function deliver(task: Task, it: Item): Promise<void> {
  const ask = it.nudge;
  const name = chat.name(ask?.to ?? '');
  const hold = (why: string): void => {
    ledger.move(task, it, 'refused', why);
    event(TEAM_EVENTS.held, `Held a reminder for ${name}`, {
      task: keyOf(task),
      to: name,
      detail: JSON.stringify({ text: it.text ?? '', why }),
    });
  };
  if (!ask) {
    hold('a reminder needs "keys" and "matters"');
    return;
  }
  const text = it.text ?? '';
  const files = attachments.ready(it).length + (it.files ?? []).length;
  const now = Date.now();
  learnZones();
  const why = !active(now)
    ? 'vacation mode is off'
    : files
      ? 'a reminder carries no files'
      : !text.trim()
        ? 'it has no text'
        : text.length > NUDGE_MAX_CHARS
          ? 'it is long'
          : nudgeRefusal(team(), ask, members(), matters(), now, fallbackZone(), {
              text,
              notes: notes(),
              names: Object.fromEntries(members().map((id) => [id, chat.name(id)])),
            });
  if (why) {
    hold(why);
    return;
  }
  const owner = chat.name(ownerIn('slack'));
  let dm = '';
  let ts = '';
  try {
    const to = await conversations.aim(null, 'asker', { person: ask.to, dm: true });
    dm = to.channel;
    const said = nudgeText(owner, text);
    ts = chat.must(
      await send({
        source: 'reminder',
        task: keyOf(task),
        to: name,
        title: `Reminded ${name}`,
        notify: firstSentence(text, 200),
        text: said,
        ...to,
        post: { md: said },
      }),
      'the reminder',
    );
  } catch (error) {
    ledger.move(task, it, 'failed', `couldn't reach ${name}: ${errorText(error)}`.slice(0, 300));
    event(TEAM_EVENTS.held, `Could not remind ${name}`, {
      task: keyOf(task),
      to: name,
      detail: errorText(error),
      ok: false,
    });
    return;
  }
  nudgeSent(team(), ask, now, fallbackZone());
  trimLedger(team(), now);
  const t = team();
  t.reminded = [...t.reminded, { to: name, text: text.trim(), matters: ask.matters }].slice(-REMINDED_KEPT);
  ledger.move(task, it, 'sent', '', { where: `to ${name}`, msgs: [[dm, ts]] });
  event(TEAM_EVENTS.nudged, `Reminded ${name}`, {
    task: keyOf(task),
    to: name,
    detail: JSON.stringify({ text, keys: ask.keys, matters: ask.matters, urgent: ask.urgent }),
  });
}

// The run's account of what is new in the team's work: raw material for the digest, one line each.
export function reported(task: Task, it: Item): void {
  const lines = (it.text ?? '')
    .split('\n')
    .map((l) => l.replace(/^[-*•]\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 30);
  const t = team();
  t.report.push(...lines.map((l) => firstSentence(l, 240)));
  t.report = t.report.slice(-REPORT_KEPT);
  ledger.move(task, it, 'sent', 'kept for the digest');
  event(TEAM_EVENTS.report, `Team progress: ${lines.length} line${lines.length === 1 ? '' : 's'}`, {
    task: keyOf(task),
    detail: JSON.stringify({ lines }),
  });
}

// --- a teammate asking for quiet ---------------------------------------------------------------------------------------

// A message of a teammate to the companion's own direct messages that asks for quiet ("snooze"): noted and answered.
// True when it was one (nothing else handles it).
export async function snoozed(msg: Message): Promise<boolean> {
  const who = msg.user ?? '';
  if (!who || !active() || !members().includes(who)) return false;
  const days = snoozeDays(msg.raw_text);
  if (days === null) return false;
  const until = Date.now() + days * DAY_MS;
  team().snoozed[who] = until;
  save();
  event(TEAM_EVENTS.snoozed, `${chat.name(who)} asked for quiet for ${days} days`, { to: chat.name(who) });
  try {
    const said = `Done, no more reminders for ${days} day${days === 1 ? '' : 's'}.`;
    await send({
      source: 'message',
      to: chat.name(who),
      title: 'Paused',
      text: said,
      ...aimAt(msg.channel, null, 'asker', who),
      post: { md: `:zzz: ${said}` },
    });
  } catch (error) {
    log.warn('vacation team: the snooze answer failed:', errorText(error));
  }
  return true;
}

// --- every pass ----------------------------------------------------------------------------------------------------

export function tick(later: (what: string, fn: () => Promise<void>) => void): void {
  if (due()) later('vacation team look', () => start());
}
