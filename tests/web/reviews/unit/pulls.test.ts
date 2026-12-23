import type { Pull } from '@agentlab/core/hub-companions';
import {
  arrange,
  chipLabels,
  ciWord,
  inLens,
  matches,
  metaLine,
  metaShort,
  needsReview,
  outdated,
  planLine,
  pullKey,
  reviewLabel,
  reviewState,
  sectionsOf,
  sizeLine,
  watchesByPull,
  watchState,
} from '@/features/reviews/utils/pulls';
import { HOUR, MINUTE, NOW, watch } from '#tests/web/support/watch.ts';

const pull = (over: Partial<Pull>): Pull => ({
  id: 'example/app#1',
  repo: 'example/app',
  number: 1,
  title: 'feat(api): add audited MCP tools',
  url: '',
  draft: false,
  author: 'example-admin',
  avatar: '',
  labels: [{ name: 'lane:red', color: 'd73a4a' }],
  additions: 10,
  deletions: 2,
  created: '2026-11-01T10:00:00Z',
  updated: '2026-11-02T10:00:00Z',
  head: 'aaa',
  ci: 'passing',
  review: null,
  outcome: 'unreviewed',
  ...over,
});

describe('pull requests', () => {
  it('searches words, numbers and qualifiers', () => {
    const p = pull({});
    expect(matches(p, 'mcp')).toBe(true);
    expect(matches(p, '#1')).toBe(true);
    expect(matches(p, 'label:red author:example')).toBe(true);
    expect(matches(p, 'label:green')).toBe(false);
    expect(matches(p, 'is:draft')).toBe(false);
    expect(matches(p, 'repo:app tools')).toBe(true);
  });

  it('filters by the outcome the hub gives each, and sorts', () => {
    const items = [
      pull({ id: 'a', additions: 500, updated: '2026-11-02T09:00:00Z' }),
      pull({ id: 'b', draft: true, updated: '2026-11-02T11:00:00Z', outcome: 'draft' }),
      pull({ id: 'c', review: { status: 'done', outcome: '', task: 't', head: 'aaa', at: '' }, outcome: 'clean' }),
    ];
    expect(arrange(items, '', 'updated', 'all').map((p) => p.id)).toEqual(['b', 'c', 'a']);
    expect(arrange(items, '', 'largest', 'all')[0]?.id).toBe('a');
    expect(arrange(items, '', 'updated', 'unreviewed').map((p) => p.id)).toEqual(['a']);
    expect(arrange(items, '', 'updated', 'clean').map((p) => p.id)).toEqual(['c']);
    expect(arrange(items, '', 'updated', 'draft').map((p) => p.id)).toEqual(['b']);
    expect(arrange(items, '', 'updated', 'blocking')).toEqual([]);
  });

  it('notices reviews of older commits', () => {
    const review = { status: 'done' as const, outcome: '', task: 't', head: 'old', at: '' };
    expect(outdated(pull({ review }))).toBe(true);
    expect(outdated(pull({ review: { ...review, head: 'aaa' } }))).toBe(false);
  });

  it('reads what waits on your review first, then your own, then the rest', () => {
    const done = { status: 'done' as const, outcome: '', task: 't', head: 'aaa', at: '' };
    const items = [
      pull({ id: 'mine' }),
      pull({ id: 'new', author: 'example-dev' }),
      pull({ id: 'draft', author: 'example-dev', draft: true, outcome: 'draft' }),
      pull({ id: 'reviewed', author: 'example-dev', review: done, outcome: 'clean' }),
      pull({ id: 'stale', author: 'example-dev', review: { ...done, head: 'old' }, outcome: 'clean' }),
      pull({
        id: 'going',
        author: 'example-dev',
        review: { ...done, status: 'working' },
        outcome: 'reviewing',
      }),
    ];
    const sections = sectionsOf(items, 'example-admin');
    expect(sections.map((s) => [s.key, s.items.map((p) => p.id)])).toEqual([
      ['needs', ['new', 'stale']],
      ['yours', ['mine']],
      ['others', ['draft', 'reviewed', 'going']],
    ]);
    const [own, theirs] = items;
    expect(sectionsOf([own!], 'example-admin').map((s) => s.key)).toEqual(['yours']);
    expect(needsReview(own!, 'example-admin')).toBe(false);
    expect(needsReview(theirs!, 'example-admin')).toBe(true);
  });

  it('narrows by lens: needs review, watching, mine', () => {
    const a = pull({ id: 'a', number: 1, repo: 'acme/shop' });
    const b = pull({ id: 'b', number: 2, repo: 'acme/shop', author: 'example-dev' });
    const watches = watchesByPull([watch('armed', { number: 2 })]);
    expect(inLens(a, 'all', 'example-admin', watches)).toBe(true);
    expect(inLens(a, 'mine', 'example-admin', watches)).toBe(true);
    expect(inLens(b, 'mine', 'example-admin', watches)).toBe(false);
    expect(inLens(b, 'needs', 'example-admin', watches)).toBe(true);
    expect(inLens(a, 'needs', 'example-admin', watches)).toBe(false);
    expect(inLens(b, 'watching', 'example-admin', watches)).toBe(true);
    expect(inLens(a, 'watching', 'example-admin', watches)).toBe(false);
  });

  it('shows a PR the watch that runs, else one that gave a verdict, never one that was stopped', () => {
    const by = watchesByPull([
      watch('done', { id: 'old', number: 1, created: 1 }),
      watch('watching', { id: 'run', number: 1, created: 2 }),
      watch('done', { id: 'done', number: 2, verdict: 'verified', created: 3 }),
      watch('stopped', { id: 'cut', number: 3, created: 4 }),
      watch('armed', { id: 'other', repo: 'acme/other', number: 4, created: 5 }),
    ]);
    expect(by.get('acme/shop#1')?.id).toBe('run');
    expect(by.get('acme/shop#2')?.id).toBe('done');
    expect(by.has('acme/shop#3')).toBe(false);
    expect(by.get(pullKey({ repo: 'Acme/Other', number: 4 }))?.id).toBe('other');
  });

  it('says where checks, review and watch stand', () => {
    expect(ciWord(pull({ ci: 'passing' }))?.word).toBe('Checks pass');
    expect(ciWord(pull({ ci: 'running' }))).toMatchObject({ word: 'Checks running', live: true });
    expect(ciWord(pull({ ci: 'failing', draft: true }))).toMatchObject({ word: 'Checks fail', tone: 'bad' });
    expect(ciWord(pull({ ci: 'passing', draft: true }))?.word).toBe('Draft');
    expect(ciWord(pull({ ci: '' }))).toBeNull();

    const review = (status: 'working' | 'done' | 'failed', head = 'aaa') => ({
      status,
      outcome: '',
      task: 't',
      head,
      at: '',
    });
    expect(reviewState(pull({}), false)).toBeNull();
    expect(reviewState(pull({}), true)).toMatchObject({ word: 'Starting…', live: true });
    expect(reviewState(pull({ review: review('working') }), false)).toMatchObject({ word: 'Reviewing…', live: true });
    expect(reviewState(pull({ review: review('failed') }), false)?.word).toBe('Review failed');
    expect(reviewState(pull({ review: review('done'), outcome: 'blocking' }), false)).toMatchObject({
      word: 'Reviewed',
      detail: 'changes asked',
      tone: 'bad',
    });
    const counts = { findings: 1, blocking: 0, open: 0, open_blocking: 0, qa: '' };
    expect(
      reviewState(pull({ review: { ...review('done', 'old'), counts }, outcome: 'findings' }), false),
    ).toMatchObject({ detail: '1 finding · new commits', tone: 'warn' });
    expect(reviewState(pull({ review: review('done'), outcome: 'findings' }), false)?.detail).toBe('findings');
    // a queued review says why it waits, in the companion's words, and a plain one says its place
    const queued = { status: 'queued' as const, outcome: 'Waiting for a free slot', task: '', head: '', at: '' };
    expect(reviewState(pull({ review: queued }), false)).toMatchObject({ word: 'Queued', detail: undefined });
    expect(reviewState(pull({ review: { ...queued, wait: { why: 'slot', since: 1 } } }), false)).toMatchObject({
      word: 'Queued',
      detail: 'waiting for a free slot',
    });
    const limited = {
      ...queued,
      outcome: 'Waiting: usage limit until 2:30 PM',
      wait: { why: 'limit', since: 1, until: 2 },
    };
    // a wait the companion names itself is a wait, not the queue: the same words as the card and the trace, no "Queued"
    expect(reviewState(pull({ review: limited }), false)).toMatchObject({
      word: 'Waiting',
      detail: 'usage limit until 2:30 PM', // the time keeps its capitals
    });
    expect(reviewLabel(pull({}))).toBe('Review');
    expect(reviewLabel(pull({ review: review('done') }))).toBe('Review again');
    expect(reviewLabel(pull({ review: review('done', 'old') }))).toBe('Review the new commits');
    expect(reviewLabel(pull({ review: review('working') }))).toBeNull();

    expect(watchState(watch('watching', { endsAt: NOW + 2 * HOUR }), NOW)).toMatchObject({
      word: 'Watching',
      detail: '2 h left',
      live: true,
    });
    expect(watchState(watch('watching', { endsAt: NOW + 25 * MINUTE }), NOW).detail).toBe('25 min left');
    expect(watchState(watch('needs_you'), NOW)).toMatchObject({ word: 'Watch needs you', toned: true });
    expect(watchState(watch('done', { verdict: 'verified' }), NOW)).toMatchObject({
      word: 'Watched',
      detail: 'verified',
      tone: 'ok',
    });
  });

  it('keeps the meta line calm and the label chips few', () => {
    const p = pull({ number: 6958, additions: 910, deletions: 245, updated: new Date().toISOString() });
    expect(metaLine(p)).toBe('app · #6958 · example-admin · just now · +910 −245');
    expect(metaShort(p)).toBe('#6958 · example-admin · just now');
    const many = pull({ labels: ['lane:red', 'agent', 'draft', 'infra', 'docs'].map((name) => ({ name, color: '' })) });
    expect(chipLabels(many)).toEqual({ shown: ['lane:red', 'agent', 'infra'], more: 1 });
    expect(chipLabels(pull({ labels: [] }))).toEqual({ shown: [], more: 0 });
  });

  it('says which rungs of the ladder a review climbed', () => {
    const plan = {
      complexity: 'small',
      risk: false,
      guard: false,
      sized: 'quick',
      reviewer: 'standard',
      lanes: 2,
      models: '',
    } as const;
    expect(planLine(plan)).toBe('Quick sized it · Standard lead');
    expect(planLine({ ...plan, sized: 'standard', advised: 2 })).toBe(
      'Standard sized it · Standard lead · Deep advised 2×',
    );
    expect(planLine({ ...plan, escalations: ['lane b asked Deep: a lock order it cannot trace'] })).toBe(
      'Quick sized it · Standard lead · lane b asked Deep: a lock order it cannot trace',
    );
    expect(planLine({ ...plan, sized: 'deep', reviewer: 'deep' })).toBe('Deep sized it · Deep lead');
    expect(planLine({ ...plan, sized: 'fixed', reviewer: 'deep' })).toBe('Fixed tier · Deep lead');
    expect(planLine({ ...plan, sized: 'none', reviewer: 'deep' })).toBe('Sizing failed · Deep lead');
    const orchestrated = { ...plan, sized: 'standard', reviewer: 'deep', mode: 'orchestrator', advised: 1 } as const;
    expect(planLine(orchestrated)).toBe('Standard sized it · Deep lead (orchestrator) · Top model advised 1×');
  });

  it('says what a review was sized as', () => {
    const plan = {
      complexity: 'small',
      risk: false,
      guard: false,
      sized: 'quick',
      reviewer: 'standard',
      lanes: 2,
      models: '',
    } as const;
    expect(sizeLine(plan)).toBe('small · 2 lanes');
    expect(sizeLine({ ...plan, lanes: 1 })).toBe('small · 1 lane');
    expect(sizeLine({ ...plan, complexity: 'trivial', lanes: 0 })).toBe('trivial · one pass');
    expect(sizeLine({ ...plan, complexity: 'large', risk: true })).toBe('large · risky · 2 lanes');
    expect(sizeLine({ ...plan, complexity: 'large', risk: true, guard: true })).toBe('large · guarded · 2 lanes');
  });
});
