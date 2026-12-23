import type { AgentWatch as Watch } from '@agentlab/core/hub-agents';
import type { Pull, PullOutcome, ReviewPlan } from '@agentlab/core/hub-companions';
import { minutes } from '@agentlab/core/convert-rules';
import type { Tone } from '@agentlab/core/hub-parts';
import { resumesLabel, SIGNIN_LABEL } from '@/shared/utils/companion';
import { ago, capitalize, plural, thousands } from '@/shared/utils/format';
import { trafficClaims, watchOver, watchPill } from '@/shared/utils/watch';

export type PullSort = 'updated' | 'created' | 'smallest' | 'largest';
export type PullFilter = 'all' | PullOutcome;
export type PullLens = 'all' | 'needs' | 'watching' | 'mine';

export const LENSES: { value: PullLens; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'needs', label: 'Needs review' },
  { value: 'watching', label: 'Watching' },
  { value: 'mine', label: 'Mine' },
];

export const SORTS: { value: PullSort; label: string }[] = [
  { value: 'updated', label: 'Recently updated' },
  { value: 'created', label: 'Newest' },
  { value: 'smallest', label: 'Smallest change' },
  { value: 'largest', label: 'Largest change' },
];

export const FILTERS: { value: PullFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'blocking', label: 'Blocking' },
  { value: 'findings', label: 'With findings' },
  { value: 'clean', label: 'Clean' },
  { value: 'reviewing', label: 'In review' },
  { value: 'failed', label: 'Review failed' },
  { value: 'unreviewed', label: 'Not reviewed' },
  { value: 'draft', label: 'Drafts' },
];

const size = (p: Pull) => p.additions + p.deletions;

/** Free words match the number, title, author or repo; `label:`, `author:`, `repo:` and `is:draft` narrow it. */
export function matches(p: Pull, query: string): boolean {
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => {
      const [k, v = ''] = word.includes(':') ? word.split(/:(.*)/) : ['', word];
      if (k === 'label') return p.labels.some((l) => l.name.toLowerCase().includes(v));
      if (k === 'author') return p.author.toLowerCase().includes(v);
      if (k === 'repo') return p.repo.toLowerCase().includes(v);
      if (k === 'is') return v === 'draft' ? p.draft : v === 'open' ? !p.draft : true;
      const w = word.replace(/^#/, '');
      return [String(p.number), p.title, p.author, p.repo].some((x) => x.toLowerCase().includes(w));
    });
}

export function arrange(items: Pull[], query: string, sort: PullSort, filter: PullFilter): Pull[] {
  const kept = items.filter((p) => matches(p, query) && (filter === 'all' || p.outcome === filter));
  const by: Record<PullSort, (a: Pull, b: Pull) => number> = {
    updated: (a, b) => b.updated.localeCompare(a.updated),
    created: (a, b) => b.created.localeCompare(a.created),
    smallest: (a, b) => size(a) - size(b),
    largest: (a, b) => size(b) - size(a),
  };
  return [...kept].toSorted(by[sort]);
}

export const isMine = (p: Pull, me: string) => !!me && p.author.toLowerCase() === me.toLowerCase();

/** The review is of an older commit than the PR's head. */
export const outdated = (p: Pull) => !!p.review?.head && p.review.head !== p.head && p.review.status === 'done';

/** A review is queued, running, waiting on someone or paused: starting another would double it. */
export const reviewGoing = (p: Pull) => {
  const s = p.review?.status;
  return s === 'queued' || s === 'working' || s === 'waiting' || s === 'paused';
};

/** Someone else's PR, ready for eyes, with no review under way and none that still holds (none, older commits, failed). */
export const needsReview = (p: Pull, me: string) =>
  !isMine(p, me) &&
  !p.draft &&
  !reviewGoing(p) &&
  (!p.review || outdated(p) || p.review.status === 'failed' || p.review.status === 'stopped');

/** A PR's key in the watches' words: its repo and number. */
export const pullKey = (p: Pick<Pull, 'repo' | 'number'>) => `${p.repo}#${p.number}`.toLowerCase();

/** The watch each PR has to show, by `pullKey`: the one running, else the last that ended with a verdict. */
export function watchesByPull(watches: readonly Watch[]): Map<string, Watch> {
  const by = new Map<string, Watch>();
  for (const w of watches.toSorted((a, b) => a.created - b.created)) {
    const key = pullKey(w);
    const had = by.get(key);
    if (!watchOver(w)) by.set(key, w);
    else if (w.state === 'done' && (!had || watchOver(had))) by.set(key, w);
  }
  return by;
}

export function inLens(p: Pull, lens: PullLens, me: string, watches: ReadonlyMap<string, Watch>): boolean {
  if (lens === 'needs') return needsReview(p, me);
  if (lens === 'mine') return isMine(p, me);
  if (lens === 'watching') {
    const w = watches.get(pullKey(p));
    return !!w && !watchOver(w);
  }
  return true;
}

export interface PullSection {
  key: 'needs' | 'yours' | 'others';
  title: string;
  items: Pull[];
}

/** What to read first: the PRs waiting on your review, then your own, then the rest; a section with none is left out. */
export function sectionsOf(items: Pull[], me: string): PullSection[] {
  const rest = items.filter((p) => !isMine(p, me));
  const sections: PullSection[] = [
    { key: 'needs', title: 'Needs your review', items: rest.filter((p) => needsReview(p, me)) },
    { key: 'yours', title: 'Yours', items: items.filter((p) => isMine(p, me)) },
    { key: 'others', title: 'Others', items: rest.filter((p) => !needsReview(p, me)) },
  ];
  return sections.filter((s) => s.items.length > 0);
}

/** A word and its tone, for one of a row's states: a check, a review or a watch. */
export interface StateWord {
  word: string;
  /** After the word: "changes asked", "2 of 3". */
  detail?: string;
  tone: Exclude<Tone, ''>;
  live?: boolean;
  toned?: boolean;
}

/** Where its checks stand; a draft says so unless its checks failed. */
export function ciWord(p: Pull): StateWord | null {
  if (p.ci === 'failing') return { word: 'Checks fail', tone: 'bad' };
  if (p.draft) return { word: 'Draft', tone: 'idle' };
  if (p.ci === 'running') return { word: 'Checks running', tone: 'info', live: true };
  if (p.ci === 'passing') return { word: 'Checks pass', tone: 'ok' };
  return null;
}

const OUTCOME_TONE: Partial<Record<PullOutcome, Exclude<Tone, ''>>> = {
  blocking: 'bad',
  findings: 'warn',
  clean: 'ok',
};

/** What a queued review waits for, in the companion's words with the first letter lowered ('waiting: usage limit until 2:30 PM'). */
export function waitWords(outcome: string): string {
  return `${outcome.charAt(0).toLowerCase()}${outcome.slice(1)}`;
}

/** A wait the companion names itself (the usage limit, the agent's sign-in): the review is waiting, not queued. */
export const namedWait = (r: { wait?: { why: string } | undefined }): boolean =>
  r.wait?.why === 'limit' || r.wait?.why === 'sign_in';

/** Where its review stands, in the words of the row's chip; `starting`: asked for here, not yet answered. */
export function reviewState(p: Pull, starting: boolean): StateWord | null {
  const r = p.review;
  if (starting) return { word: 'Starting…', tone: 'info', live: true };
  if (!r) return null;
  const place = r.run && !r.run.done ? `${r.run.n} of ${r.run.of}` : undefined;
  // a queued review that waits says why, in the words the companion gives it ('Waiting for a free slot')
  if (r.status === 'queued' && namedWait(r)) {
    return { word: 'Waiting', detail: waitWords(r.outcome).replace(/^waiting: /, ''), tone: 'idle' };
  }
  if (r.status === 'queued') return { word: 'Queued', detail: r.wait ? waitWords(r.outcome) : place, tone: 'idle' };
  if (r.status === 'paused' && r.signin) return { word: capitalize(SIGNIN_LABEL), tone: 'warn', toned: true };
  if (r.status === 'paused') return { word: 'Paused', detail: resumesLabel(r.resumes_at), tone: 'warn' };
  if (r.status === 'waiting') return { word: 'Needs you', detail: place, tone: 'warn', toned: true };
  if (r.status === 'working') return { word: 'Reviewing…', detail: place, tone: 'info', live: true };
  if (r.status === 'failed') return { word: 'Review failed', tone: 'bad' };
  if (r.status !== 'done') return { word: 'Review stopped', tone: 'bad' };
  const c = r.counts;
  const found = (c?.findings ?? 0) || (c?.open ?? 0);
  const says =
    p.outcome === 'blocking'
      ? 'changes asked'
      : p.outcome === 'findings'
        ? found
          ? plural(found, 'finding')
          : 'findings'
        : p.outcome === 'clean'
          ? 'clean'
          : '';
  return {
    word: 'Reviewed',
    detail: [says, outdated(p) && 'new commits'].filter(Boolean).join(' · ') || undefined,
    tone: OUTCOME_TONE[p.outcome] ?? 'idle',
  };
}

/** Where its watch stands, in the words of the row's chip: "Watching · 2 h left", "Watch needs you". */
export function watchState(w: Watch, now = Date.now()): StateWord {
  switch (w.state) {
    case 'mapping':
    case 'validating':
      return { word: 'Watching', detail: 'getting ready', tone: 'info', live: true };
    case 'armed':
      return { word: 'Watching', detail: 'until it merges', tone: 'idle' };
    case 'waiting_release':
      return { word: 'Watching', detail: 'merged, waiting for production', tone: 'info' };
    case 'watching':
      return {
        word: 'Watching',
        detail: trafficClaims(w, now).length
          ? 'waiting for traffic'
          : w.endsAt > now
            ? `${minutes(w.endsAt - now)} left`
            : undefined,
        tone: 'ok',
        live: true,
      };
    case 'hit':
      return { word: 'Watching', detail: 'new issue', tone: 'bad', live: true };
    case 'fixing':
      return { word: 'Watching', detail: 'fixing', tone: 'warn' };
    case 'paused_rollback':
      return { word: 'Watching', detail: 'rolled back', tone: 'warn' };
    case 'needs_you':
      return { word: 'Watch needs you', tone: 'warn', toned: true };
    default:
      return { word: 'Watched', detail: watchPill(w).label.toLowerCase(), tone: watchPill(w).tone };
  }
}

/** What the review button says, or null while one is going. */
export function reviewLabel(p: Pull): string | null {
  if (reviewGoing(p)) return null;
  if (!p.review) return 'Review';
  return outdated(p) ? 'Review the new commits' : 'Review again';
}

/** The meta line under a title: where it lives, who changed how much, and when it last changed. */
export function metaLine(p: Pull): string {
  return [p.repo.split('/').pop(), `#${p.number}`, p.author, ago(Date.parse(p.updated)), changeSize(p)]
    .filter(Boolean)
    .join(' · ');
}

/** A phone's meta line, short: its size goes under it. */
export const metaShort = (p: Pull) =>
  [`#${p.number}`, p.author, ago(Date.parse(p.updated)).replaceAll(' ', ' ')].join(' · ');

/** How much changed: "+910 −245". */
export const changeSize = (p: Pull) => `+${thousands(p.additions)} −${thousands(p.deletions)}`;

/** The labels worth a chip: the first few, as GitHub names them, never one that only says what the status already does. */
export function chipLabels(p: Pull, max = 3): { shown: string[]; more: number } {
  const names = p.labels.map((l) => l.name).filter((n) => n.toLowerCase() !== 'draft');
  return { shown: names.slice(0, max), more: Math.max(0, names.length - max) };
}

/** The ladder a review climbed: "Standard sized it · Standard lead · Deep advised 2×". */
export function planLine(plan: ReviewPlan): string {
  const sized =
    plan.sized === 'none'
      ? 'Sizing failed'
      : plan.sized === 'fixed'
        ? 'Fixed tier'
        : `${capitalize(plan.sized)} sized it`;
  const orchestrated = plan.mode === 'orchestrator';
  return [
    sized,
    `${capitalize(plan.reviewer)} lead${orchestrated ? ' (orchestrator)' : ''}`,
    ...(plan.advised ? [`${orchestrated ? 'Top model' : 'Deep'} advised ${plan.advised}×`] : []),
    ...(plan.escalations ?? []),
  ].join(' · ');
}

/** What it was sized as, under the ladder: "small · guarded · 2 lanes". */
export function sizeLine(plan: ReviewPlan): string {
  const lanes = plan.lanes ? plural(plan.lanes, 'lane') : 'one pass';
  return [plan.complexity, ...(plan.guard ? ['guarded'] : plan.risk ? ['risky'] : []), lanes].join(' · ');
}
