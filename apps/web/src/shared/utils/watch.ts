import type { AgentWatch as Watch, WatchesPage } from '@agentlab/core/hub-agents';
import { prRef } from '@agentlab/core/pull-rules';
import type { Tone } from '@agentlab/core/hub-parts';
import type {
  CheckVerdict,
  ClaimView as WatchClaim,
  FixState,
  HitView as WatchHit,
  NeedKind as WatchNeed,
  SigninState,
  Verdict,
} from '@agentlab/core/watch';
import { watchOver as stateOver, type WatchState } from '@agentlab/core/watch-rules';
import { ago, agoShort, capitalize, named, plural, timeOfDay, upcoming } from './format';

// A PR watch's words: every card state, need, stage, claim, check verdict, fix and sign-in state has its copy here,
// keyed by the machines' own states (the card reads them as they are and never works a state out of other fields). A
// watch follows one PR to production, then checks there that it did what it said and broke nothing new.

interface Pill {
  label: string;
  tone: Exclude<Tone, ''>;
  live?: boolean;
  icon: string;
}

export const WATCH_STATE: Record<WatchState, Pill> = {
  mapping: { label: 'Reading the PR', tone: 'info', live: true, icon: 'search' },
  validating: { label: 'Trying its checks', tone: 'info', live: true, icon: 'checklist' },
  armed: { label: 'Waiting for merge', tone: 'idle', icon: 'branch' },
  waiting_release: { label: 'Merged', tone: 'info', icon: 'clock' },
  watching: { label: 'Checking', tone: 'ok', live: true, icon: 'eye' },
  hit: { label: 'New issue', tone: 'bad', live: true, icon: 'alert' },
  fixing: { label: 'Fixing', tone: 'warn', icon: 'branch' },
  paused_rollback: { label: 'Rolled back', tone: 'warn', icon: 'pause' },
  needs_you: { label: 'Needs you', tone: 'warn', icon: 'alert' },
  done: { label: 'Done', tone: 'ok', icon: 'check' },
  stopped: { label: 'Stopped', tone: 'idle', icon: 'close' },
  expired: { label: 'Ended', tone: 'idle', icon: 'clock' },
};

/** The answer at the end: every claim confirmed and nothing new broke, some not confirmed, or it didn't work. */
export const VERDICT: Record<Verdict, Pill> = {
  verified: { label: 'Verified', tone: 'ok', icon: 'check' },
  partly: { label: 'Partly verified', tone: 'warn', icon: 'info' },
  failed: { label: 'Didn’t work', tone: 'bad', icon: 'alert' },
};

/** The card's pill: the verdict once it is done, else its state. */
export const watchPill = (w: Pick<Watch, 'state' | 'verdict'>): Pill =>
  w.state === 'done' && w.verdict ? VERDICT[w.verdict] : WATCH_STATE[w.state];

/** Where a claim stands, in one word: the last check's verdict while it watches, else where it ended. */
type ClaimWord = CheckVerdict | 'confirmed' | 'not_confirmed' | 'not_observable' | 'waiting' | 'set_aside' | 'to_check';

export const CLAIM_CHIP: Record<ClaimWord, Pill> = {
  to_check: { label: 'To check', tone: 'idle', icon: 'list' },
  working: { label: 'Working', tone: 'ok', icon: 'check' },
  not_working: { label: 'Not working', tone: 'bad', icon: 'alert' },
  unclear: { label: 'Unclear', tone: 'warn', icon: 'info' },
  confirmed: { label: 'Confirmed', tone: 'ok', icon: 'check' },
  not_confirmed: { label: 'Not confirmed', tone: 'warn', icon: 'info' },
  not_observable: { label: 'Not observable', tone: 'idle', icon: 'close' },
  waiting: { label: 'Waiting for traffic', tone: 'info', icon: 'clock' },
  set_aside: { label: 'Set aside', tone: 'idle', icon: 'close' },
};

export function claimWord(c: WatchClaim): ClaimWord {
  switch (c.state) {
    case 'confirmed':
    case 'not_confirmed':
    case 'set_aside':
      return c.state;
    case 'not_observable':
      return c.waiting ? 'waiting' : c.state;
    case 'failing':
      return 'not_working';
    case 'proposed':
      return 'to_check';
    case 'watching':
      return c.verdict || 'to_check';
  }
}

export const claimChip = (c: WatchClaim): Pill => CLAIM_CHIP[claimWord(c)];

/** What a check said of a claim the last time it looked. */
const CHECK_VERDICT: Record<CheckVerdict, string> = {
  working: 'Working',
  not_working: 'Not working',
  unclear: 'Couldn’t tell',
};

/** What a claim asks of production, before it's checked: "gets faster", "is used without errors". */
const ASKS: Record<WatchClaim['kind'], string> = {
  performance: 'Checks it gets faster in production',
  feature: 'Checks it’s used in production without errors',
  fix: 'Checks its error stops in production',
};

/** A claim's line under its title: the last check's verdict and why, in its words, or why it can't say. */
export function claimLine(c: WatchClaim, now = Date.now()): string {
  if (c.waiting)
    return `${capitalize(c.detail || 'No traffic has shown it yet')} · checks go on until traffic shows it`;
  if (c.setAside === 'unconfirmable') return capitalize(`can’t be checked from production: ${c.detail}`);
  if (c.state === 'set_aside') return 'Set aside by you: the watch no longer waits for it';
  if (c.state === 'not_observable') return capitalize(c.detail || 'can’t be checked from what’s connected');
  if (c.state === 'proposed') return ASKS[c.kind];
  if (c.state !== 'watching') return capitalize(c.detail);
  if (!c.verdict) return 'Waiting for its first check';
  return [CHECK_VERDICT[c.verdict], c.detail, ago(c.checkedAt, now)].filter(Boolean).join(' · ');
}

/** A model's id as people say it, kept on one line: "claude-opus-4-5" is "Opus 4.5"; any other id stays as it is. */
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!m?.[1]) return id;
  return `${capitalize(m[1])}${NBSP}${m[2] ?? ''}${m[3] ? `.${m[3]}` : ''}`;
}

/** What a confirm asks: the connectors its checks read, with only the read tools its card names under it, and any
 * release call that isn't marked read-only (its arguments are shown under it). */
export function askLine(w: Watch): string {
  const shared = sharedSheet(w);
  if (shared) {
    const numbers = shared.pending.map((p) => `#${p.number}`);
    const reads = [...new Set(shared.pending.flatMap((p) => p.reads))].toSorted();
    const who = numbers.length > 1 ? `${numbers.slice(0, -1).join(', ')} and ${numbers.at(-1)}` : numbers.join('');
    return `${who} ask first, together. Their checks will read ${reads.join(', ') || 'GitHub'} with only the read tools named below, in one chat on a quick model. Allow?`;
  }
  const parts: string[] = [];
  if (w.asks.length) {
    const one = w.asks.length === 1;
    const calls = w.asks.map((a) => `${a.server}/${a.tool}`).join(', ');
    parts.push(
      `To see the release it calls ${calls}, which ${one ? 'isn’t' : 'aren’t'} marked read-only, so ${one ? 'it' : 'they'} could change data.`,
    );
  }
  if (w.plan.reads.length)
    parts.push(
      `Its checks read ${w.plan.reads.join(', ')} with only the read tools named below${w.asks.length ? ' (allowed on their own)' : ''}, on a quick model, every 15 minutes at first.`,
    );
  return `#${w.number}’s watch ${w.asks.length ? 'needs your OK for a call that isn’t read-only' : 'asks first'}. ${parts.join(' ')} Allow?`;
}

/** How often its checks run: "hourly", "every 15 min"; before the release, when they will. */
function cadenceWords(everyMs: number): string {
  if (!everyMs) return 'start once it’s in production';
  if (everyMs === 3_600_000) return 'hourly';
  return everyMs < 3_600_000 ? `every ${everyMs / 60_000} min` : `every ${everyMs / 3_600_000} h`;
}

/** The checks' settings in one line: "Checks hourly · next 16:17 · reads Axiom, Sentry, treemap". */
export function checksLine(w: Watch, now = Date.now()): string {
  return [
    `Checks ${cadenceWords(w.checks.every)}`,
    w.next.check ? `next ${upcoming(w.next.check, now)}` : '',
    w.plan.reads.length ? `reads ${w.plan.reads.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

// What the owner is asked, said whole, and the one thing that answers it.
export const NEED: Record<WatchNeed, { line: (w: Watch) => string; action: string }> = {
  signin: {
    line: (w) => `Sign in to ${w.need?.server ?? 'it'} again: its sign-in ran out, so its checks are paused`,
    action: 'Sign in…',
  },
  connect: { line: (w) => `Connect ${w.need?.server ?? 'it'}: its checks need it to run`, action: 'Connect…' },
  confirm: { line: askLine, action: 'Allow' },
  no_signal: {
    line: (w) => `I can’t see production for ${w.repo}. Connect a log or error tool, or tell me how you check it.`,
    action: 'Tell me how…',
  },
  error: { line: (w) => `Stopped on an error: ${w.need?.detail || 'it says no more'}`, action: 'Retry' },
};

export const FIX_STATE: Record<FixState, Pill> = {
  triage: { label: 'Looking into it', tone: 'info', live: true, icon: 'search' },
  drafting: { label: 'Drafting a fix', tone: 'info', live: true, icon: 'edit' },
  pr_open: { label: 'Fix opened', tone: 'info', icon: 'branch' },
  reviewed: { label: 'Fix reviewed', tone: 'info', icon: 'branch' },
  waiting_owner: { label: 'Fix ready', tone: 'warn', icon: 'branch' },
  changes_asked: { label: 'Changes asked', tone: 'warn', icon: 'branch' },
  merging: { label: 'Merging', tone: 'info', live: true, icon: 'branch' },
  merge_running: { label: 'Merging', tone: 'info', live: true, icon: 'branch' },
  merged: { label: 'Fix merged', tone: 'ok', icon: 'check' },
  released: { label: 'Fix in production', tone: 'info', icon: 'check' },
  confirmed: { label: 'Fix confirmed', tone: 'ok', icon: 'check' },
  dismissed: { label: 'Not this PR', tone: 'idle', icon: 'info' },
  declined: { label: 'Left unmerged', tone: 'idle', icon: 'close' },
  failed: { label: 'Fix failed', tone: 'bad', icon: 'alert' },
};

// Where an issue is, in the chip of its row: new, being looked into, ours and being fixed, ready to approve, or closed.
const ISSUE_CHIP: Record<FixState, Pill> = {
  triage: { label: 'Looking into it', tone: 'info', live: true, icon: 'search' },
  drafting: { label: 'Ours: fixing', tone: 'info', live: true, icon: 'edit' },
  pr_open: { label: 'Ours: fixing', tone: 'info', icon: 'branch' },
  reviewed: { label: 'Ours: fixing', tone: 'info', icon: 'branch' },
  waiting_owner: { label: 'Fix ready to approve', tone: 'warn', icon: 'branch' },
  changes_asked: { label: 'Fix needs changes', tone: 'warn', icon: 'branch' },
  merging: { label: 'Merging the fix', tone: 'info', live: true, icon: 'branch' },
  merge_running: { label: 'Merging the fix', tone: 'info', live: true, icon: 'branch' },
  merged: { label: 'Fixed', tone: 'ok', icon: 'check' },
  released: { label: 'Fix in production', tone: 'info', icon: 'check' },
  confirmed: { label: 'Fix confirmed', tone: 'ok', icon: 'check' },
  dismissed: { label: 'Stopped', tone: 'idle', icon: 'close' },
  declined: { label: 'Left unmerged', tone: 'idle', icon: 'close' },
  failed: { label: 'Fix failed', tone: 'bad', icon: 'alert' },
};

const DISMISSED: Record<'not_ours' | 'noise', Pill> = {
  not_ours: { label: 'Not ours', tone: 'idle', icon: 'info' },
  noise: { label: 'Noise', tone: 'idle', icon: 'info' },
};

export function issueChip(h: WatchHit): Pill {
  if (!h.fix) return { label: 'New', tone: h.severe ? 'bad' : 'warn', icon: 'alert' };
  if (h.fix.state === 'dismissed' && (h.fix.verdict === 'not_ours' || h.fix.verdict === 'noise'))
    return DISMISSED[h.fix.verdict];
  return ISSUE_CHIP[h.fix.state];
}

/** Something new that broke and isn't written off (noise or not ours), nor confirmed stopped by its fix in production. */
export const isOpenIssue = (h: WatchHit) => !h.claim && h.fix?.state !== 'dismissed' && h.fix?.state !== 'confirmed';

export const SIGNIN_STATE: Record<SigninState, Pill> = {
  not_connected: { label: 'Not connected', tone: 'warn', icon: 'link' },
  ok: { label: 'Signed in', tone: 'ok', icon: 'key' },
  refreshing: { label: 'Renewing', tone: 'info', live: true, icon: 'key' },
  expired: { label: 'Expired', tone: 'warn', icon: 'key' },
  needs_signin: { label: 'Sign in again', tone: 'warn', icon: 'key' },
};

/** What broke since the release ("2 new issues since release"), or that nothing did. */
export function issuesLine(w: Watch): string {
  const broke = w.hits.filter((h) => !h.claim && h.fix?.state !== 'confirmed'); // a confirmed fix stopped it
  if (!broke.length) return w.state === 'done' ? `No new issues in ${w.hours} h after release` : 'No new issues so far';
  return `${plural(broke.length, 'new issue')} since release`;
}

interface Stage {
  label: string;
  time: string;
  note?: string;
  noteTone?: 'bad' | 'warn';
  state: 'done' | 'now' | 'next' | 'warn' | 'bad';
}

const VERDICT_STAGE: Record<Verdict, Stage['state']> = { verified: 'done', partly: 'warn', failed: 'bad' };

const REVIEW: Record<Watch['pr']['review'], string> = {
  '': '',
  pending: 'review pending',
  approved: 'approved',
  changes: 'changes asked',
};
const CHECKS: Record<Watch['pr']['checks'], string> = {
  '': '',
  pending: 'checks running',
  passing: 'checks pass',
  failing: 'checks failing',
};

export const NBSP = String.fromCodePoint(160); // "4 h" kept on one line

/** The PR's way to production, each stage with the time it was reached: Open → Merged → In production → Checking →
 * the verdict (or New issues while one is open). */
export function stagesOf(w: Watch, now = Date.now()): Stage[] {
  const at = (t: number) => (t ? (now - t < 86_400_000 ? timeOfDay(t) : ago(t, now)) : '');
  const { openedAt, mergedAt, review, checks } = w.pr;
  const merged = mergedAt > 0;
  const live = w.releasedAt > 0;
  const over = stateOver(w.state) || (live && w.endsAt > 0 && now >= w.endsAt);
  const broke = w.hits.some(isOpenIssue);
  const ending = w.state === 'done' && w.verdict ? VERDICT[w.verdict] : null;
  return [
    {
      label: 'Open',
      time: at(openedAt),
      state: merged ? 'done' : 'now',
      ...(!merged && {
        note: [REVIEW[review], CHECKS[checks]].filter(Boolean).join(' · '),
        ...((checks === 'failing' || review === 'changes') && { noteTone: 'bad' as const }),
      }),
    },
    { label: 'Merged', time: at(mergedAt), state: merged ? 'done' : 'next' },
    {
      label: 'In production',
      time: at(w.releasedAt),
      state: w.rollbackAt ? 'bad' : live ? 'done' : merged ? 'now' : 'next',
      ...(w.rollbackAt > 0 && { note: 'rolled back', noteTone: 'bad' as const }),
    },
    {
      label: `Checking (${w.hours}${NBSP}h)`,
      time:
        live && !over
          ? trafficClaims(w, now).length
            ? 'waiting for traffic'
            : `until ${upcoming(w.endsAt, now)}`
          : '',
      state: over && live ? 'done' : live ? 'now' : 'next',
    },
    {
      label: ending?.label ?? (broke ? 'New issues' : 'Verdict'),
      time: ending && w.endsAt ? at(Math.min(w.endsAt, now)) : '',
      state: ending && w.verdict ? VERDICT_STAGE[w.verdict] : broke ? 'bad' : 'next',
    },
  ];
}

// The claims a finished watch names, as the verdict didn't come out clean: "Speeds up the board query: not confirmed".
const OPEN_CLAIM = new Set<ClaimWord>(['not_confirmed', 'not_working', 'not_observable']);
const claimShort = (c: WatchClaim) => `${capitalize(c.text)}: ${claimChip(c).label.toLowerCase()}`;

/** The card's one line under its state: what is happening now and what comes next. */
export function watchLine(w: Watch, now = Date.now()): string {
  const hit = w.hits[0];
  const fix = hit?.fix;
  switch (w.state) {
    case 'mapping':
      return 'Reading what it says it does, and your connectors for how to check it';
    case 'validating':
      return 'Checking its plan can see production before anything runs';
    case 'armed':
      return `Ready when #${w.number} merges${w.next.release ? ` · looks again ${upcoming(w.next.release, now)}` : ''}`;
    case 'waiting_release':
      return w.release ? `Live once ${w.release}` : 'Waiting for production';
    case 'watching':
      return `${issuesLine(w)} · ${trafficClaims(w, now).length ? 'waiting for traffic' : `until ${upcoming(w.endsAt, now)}`}`;
    case 'hit':
      return hit ? `${hit.title} · looking into it` : 'Something new broke · looking into it';
    case 'fixing':
      return fix ? `${FIX_STATE[fix.state].label}${fix.pr ? ` · #${fix.pr.number}` : ''}` : 'Drafting a fix';
    case 'paused_rollback':
      return `Rolled back ${ago(w.rollbackAt, now)} · resumes once it’s back in production`;
    case 'needs_you':
      return w.need ? NEED[w.need.kind].line(w) : 'Needs you';
    case 'done':
      return [...w.claims.filter((c) => OPEN_CLAIM.has(claimWord(c))).map(claimShort), issuesLine(w)].join(' · ');
    case 'stopped':
    case 'expired':
      return w.why ? capitalize(w.why) : WATCH_STATE[w.state].label;
  }
}

/** A released watch in one line, and how it is going: "3 of 3 claims working · 4 new issues · 1 fix to approve". */
export function summaryOf(w: Watch): { line: string; tone: 'ok' | 'info' | 'warn' | 'bad' } {
  const words = w.claims.map(claimWord).filter((x) => x !== 'set_aside');
  const count = (...of: ClaimWord[]) => words.filter((x) => of.includes(x)).length;
  const checked = words.some((x) => x !== 'to_check');
  const broke = w.hits.filter(isOpenIssue).length;
  const approve = w.hits.filter((h) => h.fix?.state === 'waiting_owner').length;
  const line = [
    words.length &&
      (checked
        ? [
            `${count('working', 'confirmed')} of ${plural(words.length, 'claim')} working`,
            count('not_working') && `${count('not_working')} not working`,
            count('unclear') && `${count('unclear')} unclear`,
            count('waiting') && `${count('waiting')} waiting for traffic`,
          ]
            .filter(Boolean)
            .join(' · ')
        : 'Waiting for the first check'),
    broke ? plural(broke, 'new issue') : 'no new issues',
    approve && `${plural(approve, 'fix', 'fixes')} to approve`,
    w.state === 'needs_you' && 'on hold',
  ]
    .filter(Boolean)
    .join(' · ');
  const tone = count('not_working')
    ? 'bad'
    : broke || count('unclear') || approve
      ? 'warn'
      : checked && !count('waiting')
        ? 'ok'
        : 'info';
  return { line: capitalize(line), tone };
}

/** What is happening now and what comes next, said after the state in the header: "Looking into NODE-API-208 · next
 * check 3:53 PM". */
export function headLine(w: Watch, now = Date.now()): string {
  const next = w.next.check ? `next check ${upcoming(w.next.check, now)}` : '';
  const looking = w.hits.filter((h) => h.fix?.state === 'triage');
  const first = looking[0];
  const more = looking.length > 1 ? ` and ${looking.length - 1} more` : '';
  const doing =
    w.state === 'watching'
      ? ''
      : w.state === 'hit' && first
        ? `Looking into ${first.title.length > 40 ? `${first.title.slice(0, 39)}…` : first.title}${more}`
        : watchLine(w, now);
  const live = w.state === 'watching' || w.state === 'hit' || w.state === 'fixing';
  const until =
    w.state === 'watching' && w.endsAt && !trafficClaims(w, now).length ? `until ${upcoming(w.endsAt, now)}` : '';
  return [doing, live && next, until].filter(Boolean).join(' · ');
}

type Run = Watch['checks']['runs'][number];

/** One line of the activity: a milestone (a tile with its colour) or a routine check (quiet), newest first. */
export interface Entry {
  key: string;
  at: number;
  /** "4m", "2 h": how long ago, from its latest event. */
  ago: string;
  text: string;
  /** Under the text: the time span a fold covers. */
  detail?: string;
  icon: string;
  tone: Pill['tone'];
  quiet: boolean;
  /** What a tap opens: an issue or claim's detail (by `id`), the words of a line, or the checks a fold stands for. */
  kind: 'issue' | 'claim' | 'line' | 'fold';
  id?: string;
  run?: Run;
  parts?: Entry[];
}

/** What a check said: "3 working, 4 new issues". */
function runWords(r: Run): string {
  const said = [
    r.working && `${r.working} working`,
    r.notWorking && `${r.notWorking} not working`,
    r.unclear && `${r.unclear} unclear`,
    r.broke && plural(r.broke, 'new issue'),
  ].filter(Boolean);
  return said.length ? said.join(', ') : 'nothing new';
}

const sameRun = (a: Run, b: Run) =>
  a.state === b.state &&
  a.why === b.why &&
  a.working === b.working &&
  a.notWorking === b.notWorking &&
  a.unclear === b.unclear &&
  a.broke === b.broke;

/** What happened, as the log has it ("approved reading errors"), said of them: "You approved reading errors"; a link
 * to a pull request is its number. */
function logLine(by: string, what: string): string {
  const plain = what.replace(/https?:\/\/\S+\/pull\/(\d+)/g, 'PR #$1');
  return by.startsWith('the owner') ? `You ${plain}` : capitalize(plain);
}

// The icon of a log line, by how its words begin (the engine's own, apps/backend/.../engine.ts).
const LOG_ICON: [RegExp, string, Pill['tone']][] = [
  [/^in production/, 'globe', 'ok'],
  [/^extended/, 'clock', 'info'],
  [/^(approved|started|said)/, 'check', 'info'],
  [/^(stopped|declined|closed|took back)/, 'close', 'idle'],
  [/^(opened|merged)/, 'branch', 'ok'],
  [/^(retried|asked for a check)/, 'restart', 'idle'],
  [/refused|didn’t answer|couldn’t reach/, 'alert', 'warn'],
];

function logLook(what: string): { icon: string; tone: Pill['tone'] } {
  const [, icon = 'info', tone = 'idle'] = LOG_ICON.find(([words]) => words.test(what)) ?? [];
  return { icon, tone };
}

/** The watch's story, newest first, a line an event: what the log says, each claim decided, each issue and where it
 * is, and the checks, the routine ones folded ("12 checks · all working · 3:00 PM–5:45 PM") so what matters stands. */
export function activityOf(w: Watch, now = Date.now()): Entry[] {
  const line = (e: Omit<Entry, 'ago'>): Entry => ({ ...e, ago: agoShort(e.at, now) });
  const checks = w.checks.runs.map((r) =>
    line({
      key: `check-${r.at}`,
      at: r.at,
      text:
        r.state === 'running'
          ? 'Check running'
          : r.state === 'missed'
            ? `Check missed${r.why ? `: ${r.why}` : ''}`
            : `Check: ${runWords(r)}`,
      icon: r.state === 'missed' ? 'alert' : 'eye',
      tone: r.state === 'missed' ? 'warn' : 'idle',
      quiet: true,
      kind: 'line',
      run: r,
    }),
  );
  const milestones = [
    ...w.log.map((l, i) =>
      line({
        key: `log-${i}-${l.at}`,
        at: l.at,
        text: logLine(l.by, l.what),
        ...logLook(l.what),
        quiet: false,
        kind: 'line',
      }),
    ),
    ...w.claims
      .filter((c) => (c.state === 'confirmed' || c.state === 'not_confirmed') && c.checkedAt)
      .map((c) =>
        line({
          key: `claim-${c.id}`,
          at: c.checkedAt,
          text: `${claimChip(c).label}: ${capitalize(c.text)}`,
          icon: claimChip(c).icon,
          tone: claimChip(c).tone,
          quiet: false,
          kind: 'claim',
          id: c.id,
        }),
      ),
    ...w.hits.map((h) => {
      const chip = issueChip(h);
      return line({
        key: `hit-${h.id}`,
        at: h.first,
        text: h.fix?.state === 'triage' ? `Looking into ${h.title}` : `${h.title}${h.fix ? ` · ${chip.label}` : ''}`,
        icon: h.fix?.state === 'triage' ? 'search' : 'alert',
        tone: isOpenIssue(h) ? (h.severe ? 'bad' : 'warn') : 'idle',
        quiet: false,
        kind: 'issue',
        id: h.id,
      });
    }),
  ];
  // at the same moment a milestone (a claim a check just confirmed) comes before its check
  const sorted = [...milestones, ...checks].toSorted((a, b) => b.at - a.at);
  // checks that came out the same, one after another, are one line
  const folded: Entry[] = [];
  for (const e of sorted) {
    const before = folded.at(-1);
    // the checks of the line before it, newest first
    const parts = before?.kind === 'fold' ? before.parts : before?.run ? [before] : undefined;
    const newest = parts?.[0];
    if (before && parts && newest?.run && e.run && e.run.state !== 'running' && sameRun(e.run, newest.run)) {
      const all = [...parts, e];
      const missed = e.run.state === 'missed';
      const range = `${timeOfDay(e.at)}–${timeOfDay(newest.at)}`;
      const allWorking = e.run.working > 0 && !e.run.notWorking && !e.run.unclear && !e.run.broke;
      const said = missed ? e.run.why || 'no answer' : allWorking ? 'all working' : runWords(e.run);
      folded[folded.length - 1] = line({
        ...before,
        key: `fold-${e.at}`,
        at: newest.at,
        text: `${all.length} checks${missed ? ' missed' : ''} · ${said}`,
        detail: range,
        kind: 'fold',
        parts: all,
        run: undefined,
      });
    } else folded.push(e);
  }
  return folded;
}

/** Over: done, stopped or ended (the list's second group). */
export const watchOver = (w: Pick<Watch, 'state'>) => stateOver(w.state);

/** The agent page's row detail: how many are live, which PRs, and how many asks wait on the owner (the hub's count). */
export function watchesLine(watches: Watch[], you: number): string {
  const live = watches.filter((w) => !watchOver(w));
  if (!live.length) return watches.length ? 'None running' : 'None yet';
  const count = `${live.length} running: ${named(live.map((w) => `#${w.number} ${w.title}`))}`;
  return [count, you && `${you} need${you === 1 ? 's' : ''} you`].filter(Boolean).join(' · ');
}

/** The sheet one Allow covers for several PRs started together, when this watch's confirm belongs to one: shared by
 * more than one PR, or still waiting on a PR being read. A batch of one PR with nothing waiting is its plain confirm. */
export const sharedSheet = (w: Pick<Watch, 'batch'>) =>
  w.batch && (w.batch.pending.length > 1 || w.batch.waiting > 0) ? w.batch : null;

/** The read tools of a plan, by connector: "logs: query_logs, search_logs · errors: get_issue". */
export function toolsLine(reads: string[], tools: Record<string, string[]>): string {
  return reads.map((server) => `${server}: ${tools[server]?.join(', ') || 'no read tools'}`).join(' · ');
}

/** The pull requests a text names, once each in the order given (links and owner/repo#N, split by spaces, commas and
 * lines), the numbers of the lines (from 1) that hold something else, and how many lines hold anything. */
export function readPulls(text: string): { prs: string[]; bad: number[]; filled: number } {
  const seen = new Set<string>();
  const prs: string[] = [];
  const bad: number[] = [];
  let filled = 0;
  text.split('\n').forEach((line, i) => {
    const words = line.split(/[\s,]+/).filter(Boolean);
    if (words.length) filled += 1;
    if (words.some((word) => !prRef(word))) bad.push(i + 1);
    for (const word of words) {
      const ref = prRef(word);
      const key = ref ? `${ref.repo.toLowerCase()}#${ref.number}` : '';
      if (!key || seen.has(key)) continue;
      seen.add(key);
      prs.push(word);
    }
  });
  return { prs, bad, filled };
}

/** Which lines are not PR links, for under the field: "Line 2 isn’t a PR link." */
export function badLinesLine({ bad, filled }: Pick<ReturnType<typeof readPulls>, 'bad' | 'filled'>): string {
  if (!bad.length) return '';
  if (filled === 1) return 'That isn’t a PR link. Use its link or owner/repo#123.';
  const nums = bad.length > 1 ? `${bad.slice(0, -1).join(', ')} and ${bad.at(-1)}` : String(bad[0]);
  return bad.length > 1 ? `Lines ${nums} aren’t PR links.` : `Line ${nums} isn’t a PR link.`;
}

/** The windows the start sheet offers, in hours after release (the agent allows 1 to 24). */
export const WATCH_HOURS = [2, 4, 6, 12, 24];
const WATCH_HOURS_DEFAULT = 4;

/** How long a watch of these PRs checks unless asked otherwise: the first one's repository's own window, else 4 h. */
export function defaultHours(prs: string[], repoHours: Record<string, number>): number {
  const repo = prs[0] ? prRef(prs[0])?.repo.toLowerCase() : undefined;
  const own = repo ? Object.entries(repoHours).find(([name]) => name.toLowerCase() === repo)?.[1] : undefined;
  return own ?? WATCH_HOURS_DEFAULT;
}

/** The sheet's choices: the standard windows, with `picked` among them when it is another (a repository's own 3 h). */
export const hourChoices = (picked: number): number[] =>
  WATCH_HOURS.includes(picked) ? WATCH_HOURS : [...WATCH_HOURS, picked].toSorted((a, b) => a - b);

/** Whether the menu may offer one more hour: a watch that checks can always be extended. */
export const canExtend = (w: Watch): boolean => w.state === 'watching';

const CHECKING_STATES = new Set<WatchState>(['watching', 'hit', 'fixing']);

/** The usage limit holding its checks, plainly: when they resume and how far the window moved out. Empty otherwise. */
export function limitLine(w: Watch, now = Date.now()): string {
  if (!CHECKING_STATES.has(w.state) || w.limitUntil <= now) return '';
  return `Waiting for the usage limit · resumes ${timeOfDay(w.limitUntil)} · window extended to ${upcoming(w.endsAt, now)}`;
}

/** The claims a checking watch past its first window still waits on for traffic. */
export const trafficClaims = (w: Watch, now = Date.now()): WatchClaim[] =>
  w.state === 'watching' && w.releasedAt > 0 && now >= w.releasedAt + w.hours * 3_600_000
    ? w.claims.filter((c) => c.waiting)
    : [];

/** "Waiting for traffic on 2 claims · checks every 6 h": what a watch past its window does until the owner stops it. */
export function trafficLine(w: Watch, now = Date.now()): string {
  const waiting = trafficClaims(w, now);
  return waiting.length
    ? `Waiting for traffic on ${plural(waiting.length, 'claim')} · checks ${cadenceWords(w.checks.every)}`
    : '';
}

/** The check chat the running watches share, in one line: "Haiku 4.5 · 4 turns · checked 2 min ago · next 4:15 PM". */
export function groupLine(g: WatchesPage['group'], now = Date.now()): string {
  if (!g.turns) return 'Its first turn runs once a PR is in production';
  return [
    modelName(g.model),
    plural(g.turns, 'turn'),
    `checked ${ago(g.last, now)}`,
    g.next ? `next ${upcoming(g.next, now)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}
