// The fake agent's PR watches: one in each state a watch card shows (one of each need, each claim kind, state and
// verdict, each watch verdict), for the hub's tests and its throwaway instance's screenshots.
import type { ClaimView, GroupView, HitView, WatchView } from '@agentlab/core/watch';
import { HOUR_MS as H, MINUTE_MS as M, SECOND_MS as S } from '@agentlab/platform/utils/time';

const QUICK = 'claude-haiku-4-5';
const STRONG = 'claude-opus-4-5';
const USUAL = 'claude-sonnet-4-5';

const errors = (n: number) => ({ label: `errors issue ${n}`, url: `https://errors.example.com/issues/${n}` });
const logs = (q: string) => ({ label: q, url: `https://logs.example.com/q/${encodeURIComponent(q)}` });

function claim(id: string, kind: ClaimView['kind'], text: string, extra: Partial<ClaimView> = {}): ClaimView {
  return {
    id,
    kind,
    text,
    how: '',
    state: 'watching',
    waiting: false,
    setAside: '',
    verdict: '',
    checkedAt: 0,
    detail: '',
    evidence: [],
    report: '',
    ...extra,
  };
}

function hit(id: string, extra: Partial<HitView> = {}): HitView {
  return {
    id,
    claim: '',
    isNew: false,
    title: 'PaymentDeclined: card_token missing',
    why: 'PaymentDeclined rose from about 2 an hour to 41 in the last 15 minutes, all on /checkout/pay',
    severe: true,
    evidence: [errors(4211)],
    models: { triage: '', fix: '' },
    first: 0,
    last: 0,
    fix: null,
    ...extra,
  };
}

type Fix = NonNullable<HitView['fix']>;

const fixOf = (state: Fix['state'], extra: Partial<Fix> = {}): Fix => ({
  state,
  verdict: '',
  summary: '',
  pr: null,
  review: '',
  reviewUrl: '',
  why: '',
  sha: '',
  adopted: null,
  findings: '',
  ...extra,
});

const QUARTER = 15 * M;

// the checks that came back (every quarter hour, the latest 140 s ago), then each one missed, newest last
const runsOf = (now: number, count: number, missed: number, note: string): WatchView['checks']['runs'] => [
  ...Array.from({ length: count }, (_, i) => ({
    at: now - 140 * S - (count - 1 - i) * QUARTER,
    state: 'done' as const,
    why: '',
    working: 1,
    notWorking: 0,
    unclear: 0,
    broke: 0,
  })),
  ...Array.from({ length: missed }, (_, i) => ({
    at: now - 30 * S - (missed - 1 - i) * 30 * S,
    state: 'missed' as const,
    why: note,
    working: 0,
    notWorking: 0,
    unclear: 0,
    broke: 0,
  })),
];

// A check `minutes` ago that came back with these counts, or (with a reason) did not.
const checkRun = (
  now: number,
  minutes: number,
  said: Partial<Pick<WatchView['checks']['runs'][number], 'working' | 'notWorking' | 'unclear' | 'broke'>>,
  missed = '',
): WatchView['checks']['runs'][number] => ({
  at: now - minutes * M,
  state: missed ? 'missed' : 'done',
  why: missed,
  working: 0,
  notWorking: 0,
  unclear: 0,
  broke: 0,
  ...said,
});

const checks = (now: number, count: number, extra: Partial<WatchView['checks']> = {}): WatchView['checks'] => ({
  thread: count ? 'check-thread-1' : '',
  model: count ? QUICK : '',
  last: count ? now - 140 * S : 0,
  count,
  missed: 0,
  note: '',
  every: count ? QUARTER : 0,
  runs: runsOf(now, count, extra.missed ?? 0, extra.note ?? ''),
  ...extra,
});

function watch(id: string, number: number, title: string, state: WatchView['state'], now: number): WatchView {
  return {
    id,
    repo: 'acme/shop',
    number,
    title,
    url: `https://github.com/acme/shop/pull/${number}`,
    by: 'the owner in Slack',
    batch: null,
    app: 'slack',
    state,
    need: null,
    hours: 4,
    created: now - 2 * H,
    pr: { openedAt: now - 26 * H, mergedAt: 0, review: 'pending', checks: 'pending' },
    releasedAt: 0,
    endsAt: 0,
    limitUntil: 0,
    rollbackAt: 0,
    why: '',
    thread: `watch-thread-${id}`,
    models: { explore: USUAL, look: '' },
    release: 'a “deploy.yml” run on main succeeds',
    plan: {
      reads: ['errors', 'logs'],
      tools: { errors: ['get_issue_details', 'search_issues'], logs: ['query_logs'] },
      watchFor: [{ title: 'New checkout errors', how: 'errors: new issues tagged checkout since release' }],
    },
    asks: [],
    seen: '',
    claims: [],
    verdict: '',
    hits: [],
    checks: checks(now, 0),
    signins: [],
    next: { check: null, release: now + 120 * S },
    budget: { wakes: 0 },
    noSignal: [],
    summary: '',
    log: [],
  };
}

export function fakeWatches(now: number): WatchView[] {
  const merged = { mergedAt: now - 2 * H, review: 'approved' as const, checks: 'passing' as const };
  const released = {
    pr: { openedAt: now - 26 * H, ...merged },
    releasedAt: now - 75 * M,
    endsAt: now - 75 * M + 4 * H,
    checks: checks(now, 5),
    next: { check: now + 760 * S, release: null },
  };
  const ended = (hoursAgo: number) => ({
    pr: {
      openedAt: now - (hoursAgo + 30) * H,
      mergedAt: now - (hoursAgo + 6) * H,
      review: 'approved' as const,
      checks: 'passing' as const,
    },
    releasedAt: now - (hoursAgo + 4) * H,
    endsAt: now - hoursAgo * H,
    created: now - (hoursAgo + 7) * H,
    checks: { ...checks(now, 9), last: now - hoursAgo * H },
    next: { check: null, release: null },
  });
  return [
    {
      ...watch('w-hit', 412, 'Retry card tokens on timeout', 'hit', now),
      ...released,
      claims: [
        claim('timeouts', 'fix', 'stops the card token timeouts', {
          how: 'logs: count of "card token timeout" per hour',
          verdict: 'working',
          checkedAt: now - 140 * S,
          detail: 'down from about 14 an hour before release to 1 in the last hour',
          evidence: [logs('card token timeout | count by hour')],
        }),
      ],
      hits: [
        hit('h1', {
          first: now - 600 * S,
          last: now - 140 * S,
          isNew: true,
          models: { triage: STRONG, fix: '' },
          fix: fixOf('triage'),
        }),
      ],
      budget: { wakes: 1 },
    },
    {
      // a watch mid-check with many claims and issues, one being looked into
      ...watch('w-busy', 6941, 'Cache the treemap queries', 'hit', now),
      ...released,
      releasedAt: now - 3 * H,
      endsAt: now - 3 * H + 4 * H,
      checks: checks(now, 12, {
        missed: 2,
        note: 'the check chat did not answer in time',
        runs: [
          ...[170, 155, 140].map((m) => checkRun(now, m, { working: 2, unclear: 1 })),
          ...[125, 110, 95, 80].map((m) => checkRun(now, m, { working: 3 })),
          ...[65, 50, 35].map((m) => checkRun(now, m, { working: 3, broke: 1 })),
          ...[21, 19].map((m) => checkRun(now, m, {}, 'the check chat did not answer in time')),
          ...[5, 2].map((m) => checkRun(now, m, { working: 3, broke: 3 })),
        ],
      }),
      claims: [
        claim('tree-fast', 'performance', 'speeds up the treemap query for large repositories', {
          how: 'Axiom: p95 of treemap_query_ms where path == "/api/treemap" per hour, against the day before',
          verdict: 'working',
          checkedAt: now - 140 * S,
          detail: 'p95 is 210 ms since release, against 640 ms the day before',
          evidence: [logs('treemap_query_ms | p95 by hour')],
        }),
        claim('tree-ok', 'feature', 'serves cached treemaps without stale data', {
          how: 'Sentry: new issues on /api/treemap since release',
          state: 'confirmed',
          verdict: 'working',
          checkedAt: now - 175 * M,
          detail: 'served 1,820 treemaps from cache, none stale and no errors on its path',
          evidence: [errors(4400)],
        }),
        claim('tree-evict', 'fix', 'stops the out-of-memory restarts of the treemap worker', {
          how: 'Axiom: worker restarts with reason OOMKilled per hour',
          verdict: 'working',
          checkedAt: now - 140 * S,
          detail: 'no restarts since release, against 3 an hour before',
        }),
      ],
      hits: [
        hit('t1', {
          title: 'NODE-API-208: Cannot read properties of undefined (reading ‘path’)',
          why: 'raised 38 times in the last 15 minutes from the treemap cache loader, never seen before the release',
          first: now - 700 * S,
          last: now - 140 * S,
          isNew: true,
          models: { triage: STRONG, fix: '' },
          fix: fixOf('triage'),
        }),
        hit('t2', {
          title: 'TimeoutError: billing sync took over 30 s',
          why: 'the nightly billing sync timed out twice; it ran before the release too',
          severe: false,
          first: now - 4500 * S,
          last: now - 3000 * S,
          models: { triage: STRONG, fix: '' },
          fix: fixOf('dismissed', {
            verdict: 'noise',
            summary: 'A batch job that times out nightly, unrelated to the PR.',
          }),
        }),
        hit('t3', {
          title: 'RangeError: invalid array length in the tile packer',
          why: 'raised 6 times since the cache warmed up, only on repositories over 40,000 files',
          severe: false,
          first: now - 4320 * S,
          last: now - 1200 * S,
          isNew: true,
          models: { triage: STRONG, fix: STRONG },
          fix: fixOf('pr_open', {
            verdict: 'ours',
            summary: 'The packer sizes its array from the cached count.',
            pr: { repo: 'acme/shop', number: 6950, url: 'https://github.com/acme/shop/pull/6950' },
          }),
        }),
        hit('t4', {
          title: 'ECONNRESET calling the thumbnail service',
          why: 'a handful of resets an hour, all from the thumbnail service’s own restarts',
          severe: false,
          first: now - 7920 * S,
          last: now - 2000 * S,
          models: { triage: STRONG, fix: '' },
          fix: fixOf('dismissed', {
            verdict: 'not_ours',
            summary: 'The thumbnail service restarts on its own deploys.',
          }),
        }),
        hit('t5', {
          title: 'Slow query: treemap_snapshots without an index',
          why: 'one 4 s query an hour on the new snapshots table',
          severe: false,
          first: now - 900 * S,
          last: now - 300 * S,
          isNew: true,
        }),
      ],
      budget: { wakes: 3 },
      log: [
        { at: now - 3 * H - M, by: 'the owner on the hub', what: 'approved reading Axiom, Sentry, treemap for #6941' },
        { at: now - 3 * H, by: 'agentlab', what: 'in production: v3.183.5' },
        {
          at: now - 7800 * S,
          by: 'agentlab',
          what: 'extended it by 2 h: still unsure about speeds up the treemap query for large repositories',
        },
        { at: now - 1680 * S, by: 'the agent', what: 'opened the fix https://github.com/acme/shop/pull/6950' },
        { at: now - 1100 * S, by: 'triage', what: 'TimeoutError: billing sync took over 30 s: dismissed noise' },
      ],
    },
    {
      ...watch('w-fix', 409, 'Gift card balance check at checkout', 'fixing', now),
      ...released,
      claims: [
        claim('balance', 'feature', 'adds the gift card balance check', {
          how: 'logs: requests to /gift-cards/balance and their status',
          state: 'failing',
          verdict: 'not_working',
          checkedAt: now - 1800 * S,
          detail: 'every balance check fails with DrizzleQueryError on gift_cards.balance (12 since 14:05)',
          evidence: [errors(4230), logs('path:/gift-cards/balance status>=500')],
        }),
      ],
      hits: [
        hit('h2', {
          claim: 'balance',
          title: 'adds the gift card balance check isn’t working',
          why: 'every balance check fails with DrizzleQueryError on gift_cards.balance (12 since 14:05)',
          evidence: [errors(4230)],
          models: { triage: STRONG, fix: STRONG },
          first: now - 1800 * S,
          last: now - 400 * S,
          fix: fixOf('waiting_owner', {
            verdict: 'ours',
            summary: 'The migration adding gift_cards.balance never ran in production.',
            pr: { repo: 'acme/shop', number: 415, url: 'https://github.com/acme/shop/pull/415' },
            review: 'approve',
            reviewUrl: 'https://github.com/acme/shop/pull/415#pullrequestreview-1',
            sha: 'c415',
          }),
        }),
      ],
      budget: { wakes: 1 },
    },
    {
      ...watch('w-signin', 405, 'Cache product pages for an hour', 'needs_you', now),
      ...released,
      need: { kind: 'signin', server: 'errors', detail: 'its sign-in expired' },
      checks: checks(now, 4, { missed: 1, note: 'errors needs a new sign-in' }),
      signins: [{ server: 'errors', state: 'needs_signin', why: 'errors needs a new sign-in' }],
    },
    {
      ...watch('w-connect', 404, 'New shipping rates', 'needs_you', now),
      need: { kind: 'connect', server: 'logs', detail: 'logs is not connected' },
    },
    {
      ...watch('w-confirm', 403, 'Rename the coupon field', 'needs_you', now),
      pr: { openedAt: now - 5 * H, mergedAt: 0, review: 'approved', checks: 'passing' },
      release: 'a GitHub deployment to production succeeds',
      plan: {
        reads: ['errors', 'logs', 'metrics'],
        tools: {
          metrics: [], // a connector with no read tool at all
          errors: ['find_releases', 'get_issue_details', 'get_trace_details', 'search_errors', 'search_issues'],
          logs: [
            'count_events',
            'describe_dataset',
            'get_dataset_fields',
            'get_saved_queries',
            'list_datasets',
            'queryDataset',
            'search_logs',
          ],
        },
        watchFor: [{ title: 'Coupon errors at checkout', how: 'logs: errors mentioning coupon_code since release' }],
      },
      // the release call of its plan not marked read-only, with its arguments: the confirm shows exactly this
      asks: [
        {
          server: 'deploys',
          tool: 'run_query',
          args: JSON.stringify({ query: "deploys | where env == 'production' | top 5", since: '{{start}}' }, null, 1),
        },
      ],
      seen: 'a403',
      need: { kind: 'confirm', server: '', detail: '' },
      claims: [
        claim('coupon-api', 'feature', 'accepts coupon_code at checkout', {
          how: 'logs: checkouts with a coupon_code and their status',
          state: 'proposed',
        }),
        claim('copy', 'feature', 'rewords the coupon email', {
          state: 'not_observable',
          detail: 'an email’s words can’t be checked from production logs',
        }),
      ],
      next: { check: null, release: null },
    },
    {
      ...watch('w-nosignal', 402, 'Faster search suggestions', 'needs_you', now),
      need: { kind: 'no_signal', server: '', detail: 'no connected tool lists this service' },
      plan: { reads: [], tools: {}, watchFor: [] },
    },
    {
      ...watch('w-error', 401, 'Split the orders worker', 'needs_you', now),
      ...released,
      need: { kind: 'error', server: '', detail: 'three checks in a row didn’t come back' },
      checks: checks(now, 2, { missed: 3, note: 'it asked for a tool it may not use: Bash' }),
    },
    {
      ...watch('w-watching', 400, 'Speed up the board query', 'watching', now),
      ...released,
      claims: [
        claim('board', 'performance', 'speeds up the board query', {
          how: 'logs: p95 of board_query_ms per hour',
          verdict: 'working',
          checkedAt: now - 140 * S,
          detail: 'p95 is 315 ms since release, against 420 ms the day before',
          evidence: [logs('board_query_ms | p95 by hour')],
        }),
        claim('board-ok', 'feature', 'keeps the board loading for everyone', {
          how: 'errors: new issues on /board',
          state: 'confirmed',
          verdict: 'working',
          checkedAt: now - 140 * S,
          detail: 'loaded 640 times since release, no errors on its path',
          evidence: [errors(4100)],
        }),
        claim('board-cache', 'performance', 'serves repeat board loads from cache', {
          how: 'logs: share of board loads with cache=hit',
          verdict: 'unclear',
          checkedAt: now - 140 * S,
          detail: 'the logs don’t say whether a load was cached',
        }),
      ],
    },
    {
      // the agent's usage limit holds its checks: the window waits for the reset, which it moved out by the wait
      ...watch('w-limit', 411, 'Batch the search index writes', 'watching', now),
      ...released,
      endsAt: now - 75 * M + 4 * H + 100 * M,
      limitUntil: now + 100 * M,
      next: { check: null, release: null },
      claims: [
        claim('index', 'performance', 'batches the search index writes', {
          how: 'logs: index writes per request',
          verdict: 'unclear',
          checkedAt: now - 140 * S,
          detail: 'the last look found too few writes to say',
        }),
      ],
    },
    {
      // past its window with claims only traffic can show: it checks every 6 h until it does or the owner stops it
      ...watch('w-traffic', 410, 'Gift receipts by email', 'watching', now),
      pr: { openedAt: now - 60 * H, mergedAt: now - 50 * H, review: 'approved', checks: 'passing' },
      releasedAt: now - 30 * H,
      endsAt: now + 90 * M,
      checks: checks(now, 5, { every: 6 * H }),
      next: { check: now + 4 * H, release: null },
      claims: [
        claim('receipt-gift', 'feature', 'sends a receipt to the gift recipient', {
          how: 'logs: receipt emails with a gift flag',
          state: 'not_observable',
          waiting: true,
          verdict: 'unclear',
          checkedAt: now - 2 * H,
          detail: 'no order with a gift flag has been placed yet',
        }),
        claim('receipt-bulk', 'feature', 'sends the receipts of a bulk order together', {
          how: 'logs: bulk orders and their receipts',
          state: 'not_observable',
          waiting: true,
          verdict: 'unclear',
          checkedAt: now - 2 * H,
          detail: '',
        }),
        claim('receipt-words', 'feature', 'rewords the receipt email', {
          state: 'set_aside',
          setAside: 'unconfirmable',
          detail: 'an email’s words can’t be seen in production logs',
        }),
        claim('receipt-pdf', 'feature', 'attaches the receipt as a PDF', {
          state: 'set_aside',
          setAside: 'owner',
        }),
      ],
    },
    {
      ...watch('w-rollback', 399, 'Bigger image cache', 'paused_rollback', now),
      ...released,
      rollbackAt: now - 600 * S,
      next: { check: null, release: now + 300 * S },
    },
    {
      ...watch('w-waiting', 398, 'Order export in the background', 'waiting_release', now),
      pr: { openedAt: now - 9 * H, ...merged },
      claims: [
        claim('export', 'feature', 'exports orders without a timeout', {
          how: 'logs: export jobs and their outcome',
          state: 'proposed',
        }),
      ],
      next: { check: null, release: now + 90 * S },
    },
    {
      ...watch('w-armed', 397, 'Order history paging', 'armed', now),
      claims: [
        claim('paging', 'performance', 'loads order history faster', {
          how: 'logs: p95 of order_history_ms',
          state: 'proposed',
        }),
      ],
      next: { check: null, release: now + 480 * S },
    },
    {
      ...watch('w-mapping', 396, 'Address autocomplete', 'mapping', now),
      pr: { openedAt: now - 3 * H, mergedAt: 0, review: 'changes', checks: 'failing' },
      models: { explore: '', look: '' },
      plan: { reads: [], tools: {}, watchFor: [] },
      next: { check: null, release: null },
    },
    {
      ...watch('w-validating', 395, 'Wishlist sharing', 'validating', now),
    },
    // three PRs started together: two wait on one Allow, the third found nothing it could follow and is left out of it
    ...batched(now),
    {
      ...watch('w-done', 390, 'Checkout button copy', 'done', now),
      ...ended(26),
      verdict: 'verified',
      claims: [
        claim('cta', 'feature', 'shows the new checkout button', {
          how: 'logs: clicks on checkout_cta_v2',
          state: 'confirmed',
          verdict: 'working',
          checkedAt: now - 27 * H,
          detail: 'clicked 2,140 times in production, no errors on its path',
          evidence: [logs('event:checkout_cta_v2 | count')],
        }),
      ],
      summary: '#390: Verified. shows the new checkout button: confirmed; no new issues in 4 h after release.',
    },
    {
      ...watch('w-partly', 389, 'Index the board query', 'done', now),
      ...ended(30),
      verdict: 'partly',
      models: { explore: USUAL, look: STRONG },
      claims: [
        claim('index', 'performance', 'speeds up the board query', {
          how: 'logs: p95 of board_query_ms per hour',
          state: 'not_confirmed',
          verdict: 'unclear',
          checkedAt: now - 31 * H,
          detail: 'no real change: 420 ms before, 415 ms since',
          evidence: [logs('board_query_ms | p95 by hour')],
          report:
            'The new index isn’t used: the planner picks a scan on boards.updated_at. Follow-up: add the composite index.',
        }),
      ],
    },
    {
      ...watch('w-failed', 387, 'Drop the legacy price column', 'done', now),
      ...ended(44),
      verdict: 'failed',
      hits: [
        hit('h9', {
          title: 'DrizzleQueryError: column "price_legacy" does not exist',
          why: '12 errors since release from the nightly price report, never seen before',
          isNew: true,
          evidence: [errors(4302)],
          models: { triage: STRONG, fix: '' },
          fix: fixOf('dismissed', {
            verdict: 'not_ours',
            why: 'the report is retired next week; the owner chose to leave it',
          }),
        }),
      ],
    },
    {
      ...watch('w-stopped', 388, 'Remove the old banner', 'stopped', now),
      created: now - 50 * H,
      why: 'stopped by the owner on the hub',
    },
    {
      ...watch('w-expired', 385, 'Promo code limits', 'expired', now),
      created: now - 80 * H,
      why: 'it was never released within 3 days',
    },
  ];
}

// The one check chat the running watches share: what the agent page's group card shows.
export function fakeGroup(watches: WatchView[], now: number): GroupView {
  const running = watches.filter((w) => w.state === 'watching' || w.state === 'hit').map((w) => w.id);
  return {
    running,
    thread: running.length ? 'check-group-thread' : '',
    model: running.length ? QUICK : '',
    turns: running.length ? 4 : 0,
    last: running.length ? now - 140 * S : 0,
    next: running.length ? now + 760 * S : null,
    covered: running,
  };
}

// The batch the sheet shows: what each of two PRs reads, and the one left out.
function batched(now: number): WatchView[] {
  const member = (id: string, number: number, title: string) => ({
    id,
    number,
    repo: 'acme/shop',
    title,
    reads: ['errors', 'logs'],
    tools: { errors: ['get_issue_details', 'search_issues'], logs: ['query_logs'] },
    asks: [],
  });
  const pending = [
    member('w-batch-a', 431, 'Round cart totals to the cent'),
    member('w-batch-b', 432, 'Tax lines on the order email'),
  ];
  const sheet = (lead: boolean): NonNullable<WatchView['batch']> => ({
    id: 'batch-1',
    pending,
    waiting: 0,
    left: [
      {
        id: 'w-batch-c',
        number: 434,
        title: 'Dark mode for the invoice',
        why: 'nothing it could follow in production',
      },
    ],
    ready: true,
    lead,
  });
  const confirm = (id: string, number: number, title: string, lead: boolean): WatchView => ({
    ...watch(id, number, title, 'needs_you', now),
    batch: sheet(lead),
    pr: { openedAt: now - 5 * H, mergedAt: 0, review: 'approved', checks: 'passing' },
    release: 'a GitHub deployment to production succeeds',
    plan: {
      reads: ['errors', 'logs'],
      tools: { errors: ['get_issue_details', 'search_issues'], logs: ['query_logs'] },
      watchFor: [{ title: 'New errors on the cart', how: 'errors: new issues tagged cart since release' }],
    },
    seen: 'batch-seen-1',
    need: { kind: 'confirm', server: '', detail: '' },
    next: { check: null, release: null },
  });
  return [
    confirm('w-batch-a', 431, 'Round cart totals to the cent', true),
    confirm('w-batch-b', 432, 'Tax lines on the order email', false),
    {
      ...watch('w-batch-c', 434, 'Dark mode for the invoice', 'needs_you', now),
      batch: sheet(false),
      need: { kind: 'no_signal', server: '', detail: 'no connected tool lists this service' },
      plan: { reads: [], tools: {}, watchFor: [] },
    },
  ];
}
