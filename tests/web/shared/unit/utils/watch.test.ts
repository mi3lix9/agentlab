import { describe, expect, it } from 'vitest';
import type { AgentWatch as Watch } from '@agentlab/core/hub-agents';
import type { ClaimView as WatchClaim, FixState, HitView as WatchHit, WatchState } from '@agentlab/core/watch';
import {
  activityOf,
  badLinesLine,
  canExtend,
  defaultHours,
  hourChoices,
  WATCH_HOURS,
  checksLine,
  claimChip,
  claimLine,
  headLine,
  isOpenIssue,
  issueChip,
  issuesLine,
  limitLine,
  modelName,
  summaryOf,
  NBSP,
  NEED,
  askLine,
  groupLine,
  readPulls,
  sharedSheet,
  toolsLine,
  trafficLine,
  stagesOf,
  watchesLine,
  watchLine,
  watchPill,
  WATCH_STATE,
} from '@/shared/utils/watch';
import { timeOfDay, upcoming } from '@/shared/utils/format';
import { HOUR, MINUTE, NOW, SECOND, watch } from '#tests/web/support/watch.ts';

const claim = (extra: Partial<WatchClaim>): WatchClaim => ({
  waiting: false,
  setAside: '',
  id: 'c',
  kind: 'performance',
  text: 'speeds up the board query',
  how: '',
  state: 'watching',
  verdict: '',
  checkedAt: 0,
  detail: '',
  evidence: [],
  report: '',
  ...extra,
});

type Verdict = NonNullable<WatchHit['fix']>['verdict'];

const fixOf = (state: FixState, verdict: Verdict = ''): NonNullable<WatchHit['fix']> => ({
  state,
  verdict,
  summary: '',
  pr: null,
  review: '',
  reviewUrl: '',
  why: '',
  sha: '',
  adopted: null,
  findings: '',
});

const hit = (extra: Partial<WatchHit>): WatchHit => ({
  id: 'h',
  claim: '',
  isNew: true,
  title: 'TypeError',
  why: '',
  severe: false,
  evidence: [],
  models: { triage: '', fix: '' },
  first: NOW,
  last: NOW,
  fix: null,
  ...extra,
});

describe('a watch in words', () => {
  it('gives every state a line of its own', () => {
    const lines = (Object.keys(WATCH_STATE) as WatchState[]).map((s) => watchLine(watch(s), NOW));
    expect(lines.every(Boolean)).toBe(true);
    expect(watchLine(watch('watching'), NOW)).toMatch(/^No new issues so far · until /);
    expect(watchLine(watch('paused_rollback', { rollbackAt: NOW - 10 * MINUTE }), NOW)).toBe(
      'Rolled back 10 min ago · resumes once it’s back in production',
    );
    expect(watchLine(watch('expired', { why: 'it was never released' }), NOW)).toBe('It was never released');
  });

  it('says what a need asks, by kind; the confirm says what its checks read and any call not marked read-only', () => {
    const need = (kind: NonNullable<Watch['need']>['kind'], server = '') =>
      watch('needs_you', { need: { kind, server, detail: '' } });
    expect(watchLine(need('signin', 'errors'), NOW)).toBe(
      'Sign in to errors again: its sign-in ran out, so its checks are paused',
    );
    expect(watchLine(need('no_signal'), NOW)).toBe(
      'I can’t see production for acme/shop. Connect a log or error tool, or tell me how you check it.',
    );
    const reads = {
      ...need('confirm'),
      plan: { reads: ['errors', 'logs'], tools: { errors: ['get_issue', 'search_issues'], logs: [] }, watchFor: [] },
    };
    // a confirm from before reads were allowed by the watch itself
    expect(askLine(reads)).toBe(
      '#7’s watch asks first. Its checks read errors, logs with only the read tools named below, on a quick model, every 15 minutes at first. Allow?',
    );
    const confirm = { ...reads, asks: [{ server: 'deploys', tool: 'run_query', args: '{"q": "x"}' }] };
    expect(askLine(confirm)).toBe(
      '#7’s watch needs your OK for a call that isn’t read-only. To see the release it calls deploys/run_query, which isn’t marked read-only, so it could change data. Its checks read errors, logs with only the read tools named below (allowed on their own), on a quick model, every 15 minutes at first. Allow?',
    );
    const two = {
      ...confirm,
      plan: { reads: [], tools: {}, watchFor: [] },
      asks: [...confirm.asks, { server: 'ci', tool: 'runs', args: '{}' }],
    };
    expect(askLine(two)).toBe(
      '#7’s watch needs your OK for a call that isn’t read-only. To see the release it calls deploys/run_query, ci/runs, which aren’t marked read-only, so they could change data. Allow?',
    );
    expect([watchLine(confirm, NOW), NEED.confirm.action]).toEqual([askLine(confirm), 'Allow']);
    expect(Object.keys(NEED)).toHaveLength(5);
  });

  it('says each claim’s last verdict and why, in the check’s words, or why it can’t', () => {
    expect(claimLine(claim({ state: 'proposed' }), NOW)).toBe('Checks it gets faster in production');
    expect(claimLine(claim({}), NOW)).toBe('Waiting for its first check');
    const checked = { checkedAt: NOW - 2 * MINUTE, detail: 'p95 is 315 ms against 420 ms the day before' };
    expect(claimLine(claim({ verdict: 'working', ...checked }), NOW)).toBe(
      'Working · p95 is 315 ms against 420 ms the day before · 2 min ago',
    );
    expect(claimLine(claim({ verdict: 'unclear', checkedAt: NOW - 30 * SECOND }), NOW)).toBe(
      'Couldn’t tell · just now',
    );
    expect(claimLine(claim({ state: 'not_confirmed', detail: 'no real change: 420 ms → 415 ms' }))).toBe(
      'No real change: 420 ms → 415 ms',
    );
    expect(claimLine(claim({ state: 'failing', detail: 'DrizzleQueryError on gift_cards.balance (12×)' }))).toBe(
      'DrizzleQueryError on gift_cards.balance (12×)',
    );
    expect(claimLine(claim({ state: 'not_observable' }))).toBe('Can’t be checked from what’s connected');
  });

  it('says what broke against before the release, and ends with the verdict', () => {
    expect(issuesLine(watch('watching', { hits: [hit({}), hit({ id: 'h2' })] }))).toBe('2 new issues since release');
    expect(issuesLine(watch('done'))).toBe('No new issues in 4 h after release');
    expect(issuesLine(watch('done', { hits: [hit({ claim: 'c' })] }))).toBe('No new issues in 4 h after release');
    // an issue a colleague's fix was confirmed to stop no longer counts
    const fixed = hit({ fix: fixOf('confirmed') });
    expect(issuesLine(watch('watching', { hits: [fixed, hit({ id: 'h2' })] }))).toBe('1 new issue since release');
    expect(issuesLine(watch('watching', { hits: [fixed] }))).toBe('No new issues so far');
    expect(isOpenIssue(fixed)).toBe(false);
    const partly = watch('done', { verdict: 'partly', claims: [claim({ state: 'not_confirmed' })] });
    expect(watchLine(partly, NOW)).toBe(
      'Speeds up the board query: not confirmed · No new issues in 4 h after release',
    );
    expect([watchPill(watch('done', { verdict: 'partly' })).label, watchPill(watch('done')).label]).toEqual([
      'Partly verified',
      'Done',
    ]);
  });

  it('follows the PR to production, each stage with its time; before the merge its review and checks', () => {
    const open = stagesOf(
      watch('armed', { pr: { openedAt: NOW - 10 * MINUTE, mergedAt: 0, review: 'approved', checks: 'failing' } }),
      NOW,
    );
    expect(open.map((s) => [s.label, s.state])).toEqual([
      ['Open', 'now'],
      ['Merged', 'next'],
      ['In production', 'next'],
      [`Checking (4${NBSP}h)`, 'next'],
      ['Verdict', 'next'],
    ]);
    expect([open[0]?.note, open[0]?.noteTone]).toEqual(['approved · checks failing', 'bad']);
    const pr = {
      openedAt: NOW - 2.5 * HOUR,
      mergedAt: NOW - 2 * HOUR,
      review: 'approved' as const,
      checks: 'passing' as const,
    };
    const live = stagesOf(watch('hit', { pr, releasedAt: NOW - HOUR, hits: [hit({})] }), NOW);
    expect(live.map((s) => s.state)).toEqual(['done', 'done', 'done', 'now', 'bad']);
    expect(live[4]?.label).toBe('New issues');
    const done = stagesOf(
      watch('done', { pr, releasedAt: NOW - 5 * HOUR, endsAt: NOW - HOUR, verdict: 'verified' }),
      NOW,
    );
    expect(done.map((s) => [s.label, s.state])).toEqual([
      ['Open', 'done'],
      ['Merged', 'done'],
      ['In production', 'done'],
      [`Checking (4${NBSP}h)`, 'done'],
      ['Verified', 'done'],
    ]);
  });

  it('says its checks’ settings in one line: how often, the next one and what they read', () => {
    expect(checksLine(watch('armed'), NOW)).toBe('Checks start once it’s in production');
    const plan = { reads: ['Axiom', 'Sentry'], tools: {}, watchFor: [] };
    const checks = (every: number) => ({ ...watch('watching').checks, every });
    const next = { check: NOW + 10 * MINUTE, release: null };
    expect(checksLine(watch('watching', { plan, next, checks: checks(HOUR) }), NOW)).toMatch(
      /^Checks hourly · next .+ · reads Axiom, Sentry$/,
    );
    expect(checksLine(watch('watching', { plan, checks: checks(15 * MINUTE) }), NOW)).toBe(
      'Checks every 15 min · reads Axiom, Sentry',
    );
    expect(checksLine(watch('watching', { checks: checks(6 * HOUR) }), NOW)).toBe('Checks every 6 h');
  });

  it('puts a claim’s standing in one chip: the last verdict while it watches, where it ended after', () => {
    const word = (extra: Partial<WatchClaim>) => claimChip(claim(extra)).label;
    expect([
      word({ state: 'proposed' }),
      word({}),
      word({ verdict: 'working' }),
      word({ verdict: 'not_working' }),
      word({ verdict: 'unclear' }),
      word({ state: 'confirmed', verdict: 'working' }),
      word({ state: 'not_confirmed' }),
      word({ state: 'failing', verdict: 'not_working' }),
      word({ state: 'not_observable' }),
    ]).toEqual([
      'To check',
      'To check',
      'Working',
      'Not working',
      'Unclear',
      'Confirmed',
      'Not confirmed',
      'Not working',
      'Not observable',
    ]);
  });

  it('puts an issue’s place in one chip: new, looked into, ours and fixed, ready to approve, or closed', () => {
    const chip = (state: FixState | null, verdict: Verdict = '') =>
      issueChip(hit({ fix: state && fixOf(state, verdict) })).label;
    expect([
      chip(null),
      chip('triage'),
      chip('drafting', 'ours'),
      chip('reviewed', 'ours'),
      chip('waiting_owner', 'ours'),
      chip('dismissed', 'not_ours'),
      chip('dismissed', 'noise'),
      chip('dismissed'),
      chip('merged', 'ours'),
      chip('failed', 'ours'),
    ]).toEqual([
      'New',
      'Looking into it',
      'Ours: fixing',
      'Ours: fixing',
      'Fix ready to approve',
      'Not ours',
      'Noise',
      'Stopped',
      'Fixed',
      'Fix failed',
    ]);
    expect(isOpenIssue(hit({ fix: fixOf('dismissed', 'noise') }))).toBe(false);
    expect(isOpenIssue(hit({ claim: 'c' }))).toBe(false);
    expect(isOpenIssue(hit({}))).toBe(true);
  });

  it('sums a released watch up in one line, with how it is going', () => {
    const working = claim({ verdict: 'working' });
    const looking = hit({ id: 'a', fix: fixOf('triage') });
    const noise = hit({ id: 'b', fix: fixOf('dismissed', 'noise') });
    const claims = [working, { ...working, id: 'c2' }, { ...working, id: 'c3' }];
    expect(
      summaryOf(watch('hit', { claims, hits: [looking, noise, hit({ id: 'c' }), hit({ id: 'd' }), hit({ id: 'e' })] })),
    ).toEqual({ line: '3 of 3 claims working · 4 new issues', tone: 'warn' });
    expect(summaryOf(watch('watching', { claims }))).toEqual({
      line: '3 of 3 claims working · no new issues',
      tone: 'ok',
    });
    expect(summaryOf(watch('watching', { claims: [claim({})] }))).toEqual({
      line: 'Waiting for the first check · no new issues',
      tone: 'info',
    });
    const failing = [working, claim({ id: 'f', verdict: 'not_working' }), claim({ id: 'u', verdict: 'unclear' })];
    expect(
      summaryOf(watch('fixing', { claims: failing, hits: [hit({ claim: 'f', fix: fixOf('waiting_owner') })] })),
    ).toEqual({
      line: '1 of 3 claims working · 1 not working · 1 unclear · no new issues · 1 fix to approve',
      tone: 'bad',
    });
    expect(summaryOf(watch('needs_you', { claims })).line).toBe('3 of 3 claims working · no new issues · on hold');
    expect(summaryOf(watch('watching')).line).toBe('No new issues');
  });

  it('says in the header what is happening now and what comes next', () => {
    const next = { check: NOW + 10 * MINUTE, release: null };
    expect(headLine(watch('watching', { endsAt: NOW + HOUR, next }), NOW)).toMatch(/^next check .+ · until /);
    const looking = [
      hit({ id: 'a', title: 'NODE-API-208', fix: fixOf('triage') }),
      hit({ id: 'b', title: 'RangeError', fix: fixOf('triage') }),
    ];
    expect(headLine(watch('hit', { hits: looking, next }), NOW)).toMatch(
      /^Looking into NODE-API-208 and 1 more · next check /,
    );
    expect(headLine(watch('fixing', { hits: [hit({ fix: fixOf('drafting') })], next }), NOW)).toMatch(
      /^Drafting a fix · next check /,
    );
    expect(headLine(watch('armed'), NOW)).toBe(watchLine(watch('armed'), NOW));
  });

  it('tells the watch’s story newest first: checks, what people and the agent did, and what broke', () => {
    const runs = [
      { at: NOW - HOUR, state: 'done' as const, why: '', working: 3, notWorking: 0, unclear: 0, broke: 0 },
      {
        at: NOW - 30 * MINUTE,
        state: 'missed' as const,
        why: 'the chat did not answer in time',
        working: 0,
        notWorking: 0,
        unclear: 0,
        broke: 0,
      },
      { at: NOW - 15 * MINUTE, state: 'done' as const, why: '', working: 2, notWorking: 1, unclear: 0, broke: 4 },
      { at: NOW - MINUTE, state: 'running' as const, why: '', working: 0, notWorking: 0, unclear: 0, broke: 0 },
    ];
    const log = [
      { at: NOW - 2 * HOUR, by: 'the owner on the hub', what: 'approved reading Axiom for #7' },
      { at: NOW - 7100 * SECOND, by: 'agentlab', what: 'in production: v3.183.5' },
    ];
    const hits = [
      hit({ id: 'looking', title: 'NODE-API-208', first: NOW - 800 * SECOND, fix: fixOf('triage') }),
      hit({ id: 'claim', claim: 'c', title: 'the cache isn’t working', first: NOW - 2000 * SECOND }),
      hit({ id: 'new', title: 'RangeError', first: NOW - 5000 * SECOND }),
    ];
    const story = activityOf(watch('hit', { checks: { ...watch('hit').checks, runs }, log, hits }), NOW);
    expect(story.map((e) => [e.kind, e.text, e.ago])).toEqual([
      ['line', 'Check running', '1m'],
      ['issue', 'Looking into NODE-API-208', '13m'],
      ['line', 'Check: 2 working, 1 not working, 4 new issues', '15m'],
      ['line', 'Check missed: the chat did not answer in time', '30m'],
      ['issue', 'the cache isn’t working', '33m'],
      ['line', 'Check: 3 working', '1h'],
      ['issue', 'RangeError', '1h'],
      ['line', 'In production: v3.183.5', '1h'],
      ['line', 'You approved reading Axiom for #7', '2h'],
    ]);
    // a milestone stands out, a routine check is quiet
    expect(story.filter((e) => e.quiet).every((e) => e.text.startsWith('Check'))).toBe(true);
    expect(story.find((e) => e.text.startsWith('In production'))).toMatchObject({ quiet: false, icon: 'globe' });
    const quiet = {
      at: NOW - MINUTE,
      state: 'done' as const,
      why: '',
      working: 0,
      notWorking: 0,
      unclear: 0,
      broke: 0,
    };
    expect(activityOf(watch('hit', { checks: { ...watch('hit').checks, runs: [quiet] } }), NOW)[0]?.text).toBe(
      'Check: nothing new',
    );
  });

  it('folds checks that came out the same into one line, and says nothing raw: a pull request is its number', () => {
    const done = (minutes: number, extra: Partial<Watch['checks']['runs'][number]> = {}) => ({
      at: NOW - minutes * MINUTE,
      state: 'done' as const,
      why: '',
      working: 3,
      notWorking: 0,
      unclear: 0,
      broke: 0,
      ...extra,
    });
    const missed = (minutes: number) => done(minutes, { state: 'missed', why: 'it did not answer', working: 0 });
    const runs = [done(150), done(135), done(120), done(105, { broke: 1 }), missed(90), missed(75), done(60), done(45)];
    const log = [
      { at: NOW - 30 * MINUTE, by: 'the agent', what: 'opened the fix https://github.com/acme/shop/pull/6950' },
    ];
    const claims = [claim({ id: 'ok', state: 'confirmed', verdict: 'working', checkedAt: NOW - 9600 * SECOND })];
    const story = activityOf(watch('watching', { checks: { ...watch('hit').checks, runs }, log, claims }), NOW);
    expect(story.map((e) => [e.kind, e.text])).toEqual([
      ['line', 'Opened the fix PR #6950'],
      ['fold', '2 checks · all working'],
      ['fold', '2 checks missed · it did not answer'],
      ['line', 'Check: 3 working, 1 new issue'],
      ['fold', '3 checks · all working'],
      ['claim', 'Confirmed: Speeds up the board query'],
    ]);
    // a fold opens to the checks it stands for, newest first
    expect(story[1]?.detail).toMatch(/.+–.+/);
    expect(story[1]?.parts?.map((p) => p.ago)).toEqual(['45m', '1h']);
    expect(story[4]?.parts).toHaveLength(3);
    expect(JSON.stringify(story)).not.toContain('https://');
  });

  it('names each model as people say it, on one line', () => {
    expect(
      ['claude-opus-4-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-4', 'gpt-5-codex', ''].map(modelName),
    ).toEqual([`Opus${NBSP}4.5`, `Haiku${NBSP}4.5`, `Sonnet${NBSP}4`, 'gpt-5-codex', '']);
  });

  it('says who waits', () => {
    const need = { kind: 'confirm' as const, server: '', detail: '' };
    const all = [watch('watching'), watch('needs_you', { need }), watch('done')];
    expect([watchesLine(all, 1), watchesLine([], 0), watchesLine([watch('done')], 0)]).toEqual([
      '2 running: #7 A change +1 · 1 needs you',
      'None yet',
      'None running',
    ]);
    expect(watchesLine([watch('needs_you', { need })], 2)).toBe('1 running: #7 A change · 2 need you');
  });

  it('draws a partly verified watch in the warning colour, apart from one that didn’t work', () => {
    const pr = {
      openedAt: NOW - 2.5 * HOUR,
      mergedAt: NOW - 2 * HOUR,
      review: 'approved' as const,
      checks: 'passing' as const,
    };
    const ended = (verdict: 'partly' | 'failed') =>
      stagesOf(watch('done', { pr, releasedAt: NOW - 5 * HOUR, endsAt: NOW - HOUR, verdict }), NOW)[4];
    expect([ended('partly'), ended('failed')].map((s) => [s?.label, s?.state])).toEqual([
      ['Partly verified', 'warn'],
      ['Didn’t work', 'bad'],
    ]);
  });
});

describe('PRs watched together', () => {
  const member = (id: string, number: number, reads: string[]) => ({
    id,
    number,
    repo: 'acme/shop',
    title: `PR ${number}`,
    reads,
    tools: Object.fromEntries(reads.map((r) => [r, ['get_issue']])),
    asks: [],
  });
  const batch = (extra: Partial<NonNullable<Watch['batch']>> = {}): NonNullable<Watch['batch']> => ({
    id: 'b1',
    pending: [member('a', 7, ['errors']), member('b', 8, ['logs', 'errors'])],
    waiting: 0,
    left: [],
    ready: true,
    lead: true,
    ...extra,
  });

  it('shares one sheet when several PRs wait on it or one is still being read, else the plain confirm', () => {
    const need = { kind: 'confirm' as const, server: '', detail: '' };
    expect(sharedSheet(watch('needs_you', { need, batch: batch() }))).not.toBeNull();
    expect(
      sharedSheet(watch('needs_you', { need, batch: batch({ pending: [member('a', 7, ['logs'])], waiting: 1 }) })),
    ).not.toBeNull();
    expect(sharedSheet(watch('needs_you', { need, batch: batch({ pending: [member('a', 7, ['logs'])] }) }))).toBeNull();
    expect(sharedSheet(watch('needs_you', { need }))).toBeNull();
  });

  it('asks once for all of them, naming each PR and the connectors the union reads', () => {
    const need = { kind: 'confirm' as const, server: '', detail: '' };
    expect(askLine(watch('needs_you', { need, batch: batch() }))).toBe(
      '#7 and #8 ask first, together. Their checks will read errors, logs with only the read tools named below, in one chat on a quick model. Allow?',
    );
  });

  it('reads the PRs a text names, once each, from links and owner/repo#N split by spaces, commas and lines', () => {
    expect(readPulls('https://github.com/acme/shop/pull/7, acme/shop#8\nacme/api#9 acme/SHOP#8').prs).toEqual([
      'https://github.com/acme/shop/pull/7',
      'acme/shop#8',
      'acme/api#9',
    ]);
    expect(readPulls('')).toEqual({ prs: [], bad: [], filled: 0 });
  });

  it('says which lines are not PR links, and when there is only one', () => {
    const two = readPulls('acme/shop#8\nnonsense\n\nacme/api#9 #11');
    expect(two).toEqual({ prs: ['acme/shop#8', 'acme/api#9'], bad: [2, 4], filled: 3 });
    expect(badLinesLine(two)).toBe('Lines 2 and 4 aren’t PR links.');
    expect(badLinesLine(readPulls('acme/shop#8\nnonsense'))).toBe('Line 2 isn’t a PR link.');
    expect(badLinesLine(readPulls('nonsense'))).toBe('That isn’t a PR link. Use its link or owner/repo#123.');
    expect(badLinesLine(readPulls('x\ny\nz\nacme/shop#8'))).toBe('Lines 1, 2 and 3 aren’t PR links.');
    expect(badLinesLine(readPulls('acme/shop#8\n  \n'))).toBe('');
  });

  it('offers 2 to 24 hours, the repository’s own window first, else 4', () => {
    expect(WATCH_HOURS).toEqual([2, 4, 6, 12, 24]);
    const own = { 'acme/Shop': 12, 'acme/api': 3 };
    expect(defaultHours([], own)).toBe(4);
    expect(defaultHours(['https://github.com/acme/shop/pull/7'], own)).toBe(12);
    expect(defaultHours(['acme/other#1'], own)).toBe(4);
    expect(hourChoices(12)).toEqual([2, 4, 6, 12, 24]);
    expect(hourChoices(3)).toEqual([2, 3, 4, 6, 12, 24]);
  });

  it('offers one more hour while it checks, however long it has run: a window has no limit', () => {
    const live = { releasedAt: NOW, endsAt: NOW + 12 * HOUR };
    expect(canExtend(watch('watching', live))).toBe(true);
    expect(canExtend(watch('watching', { ...live, endsAt: NOW + 24 * HOUR }))).toBe(true);
    expect(canExtend(watch('watching', { ...live, endsAt: NOW + 30 * 24 * HOUR }))).toBe(true);
    expect(canExtend(watch('done', live))).toBe(false);
  });

  it('says a usage limit’s wait plainly: when it resumes and how far the window moved out', () => {
    const held = watch('watching', { releasedAt: NOW - HOUR, endsAt: NOW + 3 * HOUR, limitUntil: NOW + 90 * MINUTE });
    expect(limitLine(held, NOW)).toBe(
      `Waiting for the usage limit · resumes ${timeOfDay(NOW + 90 * MINUTE)} · window extended to ${upcoming(NOW + 3 * HOUR, NOW)}`,
    );
    // once the reset is past, or when it is not checking, there is no such line
    expect(limitLine({ ...held, limitUntil: NOW - MINUTE }, NOW)).toBe('');
    expect(limitLine({ ...held, state: 'done' }, NOW)).toBe('');
    expect(limitLine({ ...held, limitUntil: 0 }, NOW)).toBe('');
  });

  it('says a watch waiting for traffic plainly, and stops saying “until” when it has no end', () => {
    const waiting = claim({ id: 'old', state: 'not_observable', waiting: true, detail: 'no requests reached it' });
    const w = watch('watching', {
      hours: 4,
      releasedAt: NOW - 5 * HOUR,
      endsAt: NOW + 7 * HOUR,
      checks: { ...watch('watching').checks, every: 6 * HOUR },
      claims: [
        waiting,
        claim({ id: 'b', state: 'not_observable', waiting: true }),
        claim({ id: 'c', state: 'confirmed' }),
      ],
    });
    expect(trafficLine(w, NOW)).toBe('Waiting for traffic on 2 claims · checks every 6 h');
    expect(summaryOf(w)).toEqual({
      line: '1 of 3 claims working · 2 waiting for traffic · no new issues',
      tone: 'info',
    });
    expect(watchLine(w, NOW)).toContain('waiting for traffic');
    expect(watchLine(w, NOW)).not.toContain('until');
    expect(headLine(w, NOW)).not.toContain('until');
    // inside its first window: the usual card
    expect(trafficLine({ ...w, releasedAt: NOW - HOUR }, NOW)).toBe('');
    expect(watchLine({ ...w, releasedAt: NOW - HOUR }, NOW)).toContain('until');
    // a claim still being judged is not waiting: the card goes back to its cadence's words
    const judged = { ...w, claims: [...w.claims, claim({ id: 'd', state: 'watching', verdict: 'working' })] };
    expect(trafficLine({ ...judged, claims: judged.claims.slice(2) }, NOW)).toBe('');
    expect(claimChip(waiting)).toEqual({ label: 'Waiting for traffic', tone: 'info', icon: 'clock' });
    expect(claimLine(waiting, NOW)).toBe('No requests reached it · checks go on until traffic shows it');
  });

  it('shows a claim set aside by the watch with its reason, one set aside by the owner as theirs, and leaves both out of the count', () => {
    const never = claim({
      id: 'n',
      state: 'set_aside',
      setAside: 'unconfirmable',
      detail: 'the old tables are dropped',
    });
    const mine = claim({ id: 'm', state: 'set_aside', setAside: 'owner' });
    expect(claimLine(never, NOW)).toBe('Can’t be checked from production: the old tables are dropped');
    expect(claimLine(mine, NOW)).toBe('Set aside by you: the watch no longer waits for it');
    expect(claimChip(never).label).toBe('Set aside');
    const w = watch('watching', {
      claims: [claim({ id: 'a', state: 'confirmed', verdict: 'working' }), never, mine],
    });
    expect(summaryOf(w).line).toBe('1 of 1 claim working · no new issues');
  });

  it('says the read tools of each connector, and the shared chat', () => {
    expect(toolsLine(['errors', 'logs'], { errors: ['get_issue', 'search'], logs: [] })).toBe(
      'errors: get_issue, search · logs: no read tools',
    );
    const group = {
      running: ['a', 'b'],
      thread: 't',
      link: 'l',
      model: 'claude-haiku-4-5',
      turns: 4,
      last: NOW - 2 * MINUTE,
      next: NOW + 12 * MINUTE,
      covered: ['a', 'b'],
    };
    expect(groupLine(group, NOW)).toBe(
      `Haiku${NBSP}4.5 · 4 turns · checked 2 min ago · next ${timeOfDay(NOW + 12 * MINUTE)}`,
    );
    expect(groupLine({ ...group, turns: 0, last: 0, next: null }, NOW)).toBe(
      'Its first turn runs once a PR is in production',
    );
  });
});
