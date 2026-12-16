// The timeline of a review, end to end: what happened to it, in order, from the steps recorded as it went. A step the
// review should have recorded and did not (a review made before the trace existed, or a step that failed to write) shows as
// "not recorded" in its place, so a gap reads as a gap and never as nothing having happened.

// One recorded event of the review's key (a `trace` step, or an older event that names the task).
export interface TraceEvent {
  at: number;
  kind: string | null;
  title: string | null;
  to: string | null;
  detail: string | null;
  ok: boolean;
}

export interface TraceFacts {
  events: readonly TraceEvent[]; // its events, oldest first, whatever key they were written on
  ending: 'working' | 'done' | 'failed'; // how the task stands
  published: boolean; // its review was posted on GitHub
  link: string; // where the review is on GitHub ('' when it is not)
  earlier?: Other | undefined; // the review of the same PR this one asks again
  later: readonly Other[]; // the reviews that ask this one again
}

// Another review of the same PR: when it was asked for and how it ended ('changes requested', 'approved', 'failed', ...).
export interface Other {
  id: string;
  title: string;
  at: number;
  ending: string;
}

export interface TraceLine {
  at: number | null; // null: not recorded
  actor: string;
  step: string; // the step's name; an older event's kind
  title: string; // how it reads in the list
  outcome: string;
  link: string;
  ok: boolean;
  recorded: boolean;
  to?: string; // the case of another review this step leads to (a re-review's earlier or later one)
}

// The steps every review goes through, in order, and how a missing one reads.
const CORE = [
  ['requested', 'Asked for'],
  ['gated', 'Checked it could start'],
  ['started', 'Review started'],
  ['handed', 'Review handed over'],
  ['posted', 'Posted on GitHub'],
  ['done', 'Finished'],
] as const;
const NOT_RECORDED = 'not recorded';

// The events the companion wrote for a review before it recorded steps, as the step each says.
const LEGACY_STEP: Readonly<Record<string, string>> = { finished: 'done', paused: 'waiting' };

interface Detail {
  step?: string;
  outcome?: string;
  link?: string;
}

function detailOf(e: TraceEvent): Detail {
  if (!e.detail) return {};
  try {
    const d: unknown = JSON.parse(e.detail);
    return d && typeof d === 'object' ? d : {};
  } catch {
    return {};
  }
}

// An older event of the task (before steps were recorded) reads as a step named for its kind, its detail as the outcome.
function lineOf(e: TraceEvent): TraceLine {
  if (e.kind === 'trace') {
    const d = detailOf(e);
    return {
      at: e.at,
      actor: e.to ?? 'system',
      step: d.step ?? 'step',
      title: e.title ?? d.step ?? '',
      outcome: d.outcome ?? '',
      link: d.link ?? '',
      ok: e.ok,
      recorded: true,
    };
  }
  return {
    at: e.at,
    actor: e.to ?? 'system',
    step: LEGACY_STEP[e.kind ?? ''] ?? e.kind ?? 'event',
    title: e.title ?? '',
    outcome: e.detail ?? '',
    link: '',
    ok: e.ok,
    recorded: true,
  };
}

// Which core steps this review should have, by how it stands: a posted review was handed over, posted and finished; one that
// ended without posting finished or failed.
function expected(f: TraceFacts, lines: readonly TraceLine[]): string[] {
  // a request the gate refused never became a review: nothing more is due (a refusal of a later ask, written on a review that
  // did start, says nothing of this one)
  if (lines.some((l) => l.step === 'gated' && !l.ok) && !lines.some((l) => l.step === 'started')) {
    return ['requested', 'gated'];
  }
  const upTo = ['requested', 'gated', 'started'];
  if (f.ending === 'done') return f.published ? [...upTo, 'handed', 'posted', 'done'] : [...upTo, 'done'];
  if (f.ending === 'failed') return [...upTo, 'failed'];
  return upTo;
}

// What the chat state manager did to a case's T3 chat ("Chat settled", "Chat made active"), each with why: the steps of the
// events given that it recorded, oldest first. Any case has them, not only a review.
export function chatSteps(events: readonly TraceEvent[]): TraceLine[] {
  return events
    .filter((e) => e.kind === 'trace' && detailOf(e).step === 'chat')
    .map(lineOf)
    .toSorted((a, b) => (a.at ?? 0) - (b.at ?? 0));
}

// The review's timeline in order, each step one line; the gaps are placeholders in the place the step belongs.
export function trace(f: TraceFacts): TraceLine[] {
  const all = f.events.map(lineOf);
  // an older event that names a step the trace records too (the start) is the same thing said twice
  const recorded = new Set(f.events.flatMap((e, i) => (e.kind === 'trace' ? [all[i]?.step] : [])));
  const lines = all.filter((l, i) => f.events[i]?.kind === 'trace' || !recorded.has(l.step));
  const order = (step: string): number => CORE.findIndex(([name]) => name === step);
  const have = new Set(lines.map((l) => l.step));
  for (const step of expected(f, lines)) {
    if (have.has(step)) continue;
    if (step === 'failed' && have.has('stopped')) continue;
    const label = CORE.find(([name]) => name === step)?.[1] ?? 'Ended';
    const gap: TraceLine = {
      at: null,
      actor: '',
      step,
      title: label,
      outcome: NOT_RECORDED,
      link: step === 'posted' ? f.link : '',
      ok: true,
      recorded: false,
    };
    // before the first step that comes after it, else after the last that comes before it, else where its kind belongs
    if (step === 'failed') {
      lines.push(gap);
      continue;
    }
    const rank = order(step);
    const later = lines.findIndex((l) => order(l.step) > rank);
    const earlier = lines.findLastIndex((l) => order(l.step) !== -1 && order(l.step) <= rank);
    lines.splice(later !== -1 ? later : earlier !== -1 ? earlier + 1 : rank <= 2 ? 0 : lines.length, 0, gap);
  }
  if (f.earlier) placed(lines, linkTo('earlier', 'Earlier review of this pull request', f.earlier));
  for (const l of f.later) placed(lines, linkTo('later', 'Asked again: a later review', l));
  return lines;
}

// A line that points at another review of the PR, at the time that one was asked for.
function linkTo(step: 'earlier' | 'later', title: string, o: Other): TraceLine {
  return { at: o.at, actor: 'system', step, title, outcome: o.ending, link: '', ok: true, recorded: true, to: o.id };
}

// Put `line` before the first step that came after it, else last: a link reads where it happened, not above the review. A
// step not recorded has no time: it belongs to this review, so it comes after an earlier review and before a later one.
function placed(lines: TraceLine[], line: TraceLine): void {
  const next = lines.findIndex((l) => (l.at === null ? line.step === 'earlier' : l.at > (line.at ?? 0)));
  if (next === -1) lines.push(line);
  else lines.splice(next, 0, line);
}
