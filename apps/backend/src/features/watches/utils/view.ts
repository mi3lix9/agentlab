// A watch as the hub shows it: its machines' states (the watch's, each claim's, each connector sign-in's, each fix's),
// the PR's way to production, its checks and the model each step ran on, and its jobs' next runs, read as they are,
// never inferred from other fields.
import { GroupView, WatchView, watchOver } from '@agentlab/core/watch';
import { claimWaiting } from '@/features/watches/claim.machine.ts';
import type { SigninKeeper } from '@/features/connectors/index.ts';
import { issuesText } from '@agentlab/platform/rpc/fastify';
import * as sheet from './batch.ts';
import { verdictFor, watchEveryMs, type WatchDeps, type WatchJobs } from './engine.ts';
import { signalWords } from './release.ts';
import * as store from './store.ts';

const RUNS_SHOWN = 30; // the checks of a day at 15 minutes then hourly

// One watch's view, or null (logged) when it can't be built or breaks the contract: the others still answer.
export async function shownView(d: WatchDeps, w: store.WatchRow): Promise<WatchView | null> {
  try {
    const shown = WatchView.safeParse(await viewOf(d, w));
    if (shown.success) return shown.data;
    d.ctx.log.error(`watch ${w.id} left out of the list, its view breaks the contract: ${issuesText(shown.error)}`);
  } catch (error) {
    d.ctx.log.error(`watch ${w.id} left out of the list, its view failed:`, error);
  }
  return null;
}

// The one check the running watches share: its chat, when it last ran and next is due, and the watches it covered.
export async function groupOf(d: store.Store & { jobs: WatchJobs }): Promise<GroupView> {
  const running = store
    .allWatches(d, 200)
    .filter((w) => !watchOver(w.state))
    .toSorted((a, b) => a.created - b.created);
  const chat = store.lastCheckChat(d);
  const last = chat ? d.repo.checksOnThread(chat.thread).at(-1) : undefined;
  const turn = last ? store.turnOf(d, last) : [];
  const due = await Promise.all(
    running.filter((w) => w.context.releasedAt > 0 && !w.context.windowOver).map((w) => d.jobs.next(`check-${w.id}`)),
  );
  const soonest = due.flatMap((at) => (at === null ? [] : [at]));
  return GroupView.parse({
    running: running.map((w) => w.id),
    thread: chat?.thread ?? '',
    model: chat?.model ?? '',
    turns: chat?.turns ?? 0,
    last: last?.at ?? 0,
    next: soonest.length ? Math.min(...soonest) : null,
    covered: turn.map((r) => r.watchId),
  });
}

// What the batch the watch belongs to shows: who waits on the one Allow, who is still being read, who was left out.
function batchView(d: store.Store, w: store.WatchRow): WatchView['batch'] {
  if (!w.batch) return null;
  const s = sheet.standing(d, w);
  return {
    id: w.batch,
    pending: s.pending.map((m) => ({
      id: m.id,
      number: m.number,
      repo: m.repo,
      title: m.title,
      reads: m.plan.reads,
      tools: m.plan.tools ?? {},
      asks: m.asks.map((a) => ({ server: a.server, tool: a.tool, args: JSON.stringify(a.args, null, 1) })),
    })),
    waiting: s.waiting.length,
    left: s.left.map((l) => ({ id: l.watch.id, number: l.watch.number, title: l.watch.title, why: l.why })),
    ready: s.ready,
    lead: s.pending[0]?.id === w.id,
  };
}

export async function viewOf(
  d: store.Store & { jobs: WatchJobs; signin: Pick<SigninKeeper, 'rows'> },
  w: store.WatchRow,
): Promise<WatchView> {
  const reads = new Set(w.plan.reads);
  const signins = d.signin.rows().filter((s) => reads.has(s.server));
  const checks = store.checksOf(d, w.id);
  const done = checks.filter((c) => c.state === 'done');
  const chat = checks.findLast((c) => c.thread);
  const last = checks.at(-1);
  const config = w.config;
  const hits = store.hitsOf(d, w.id);
  return {
    id: w.id,
    repo: w.repo,
    number: w.number,
    title: w.title,
    url: w.url,
    by: w.by,
    batch: batchView(d, w),
    app: w.called?.app ?? '',
    state: w.state,
    need: w.context.need,
    hours: w.context.hours,
    created: w.created,
    pr: w.pr,
    releasedAt: w.context.releasedAt,
    endsAt: w.context.endsAt,
    limitUntil: w.context.limitUntil,
    rollbackAt: w.context.rollbackAt,
    why: w.context.why,
    thread: w.thread,
    models: w.models,
    release: config ? signalWords(config.release) : '',
    plan: {
      reads: w.plan.reads,
      tools: w.plan.tools ?? {},
      watchFor: w.plan.watchFor.map((f) => ({ title: f.title, how: f.how })),
    },
    asks: w.asks.map((a) => ({ server: a.server, tool: a.tool, args: JSON.stringify(a.args, null, 1) })),
    seen: w.context.need?.kind === 'confirm' ? sheet.seenFor(d, w) : '',
    claims: store.claimsOf(d, w.id).map((c) => ({
      id: c.spec.id,
      kind: c.spec.kind,
      text: c.spec.text,
      how: c.spec.how,
      state: c.state,
      waiting: !watchOver(w.state) && claimWaiting(c.state, c.context),
      setAside: c.context.aside,
      verdict: c.context.verdict,
      checkedAt: c.context.checkedAt,
      detail: c.context.detail,
      evidence: c.context.evidence,
      report: c.context.report,
    })),
    verdict: w.state === 'done' ? verdictFor(d, w) : '',
    hits: hits
      .toSorted((a, b) => b.first - a.first)
      .map((h) => {
        // an issue covered by another's fix PR shows that fix (its state, PR and review) with its own summary
        const fix = store.fixHolder(hits, h);
        return {
          id: h.id,
          claim: h.claim,
          isNew: h.isNew,
          title: h.title,
          why: h.why,
          severe: h.severe,
          evidence: h.evidence,
          models: h.models,
          first: h.first,
          last: h.last,
          fix:
            fix.fixState && fix.fixContext && h.fixContext
              ? {
                  state: fix.fixState,
                  summary: h.fixContext.summary,
                  pr: fix.fixContext.pr,
                  verdict: h.fixContext.verdict,
                  review: fix.fixContext.review,
                  reviewUrl: fix.fixContext.reviewUrl,
                  why: fix.fixContext.why,
                  sha: fix.fixContext.sha,
                  adopted: fix.fixContext.adopted,
                  findings: fix.fixContext.findings,
                }
              : null,
        };
      }),
    checks: {
      thread: chat?.thread ?? '',
      model: chat?.model ?? '',
      last: done.at(-1)?.at ?? 0,
      count: done.length,
      missed: checks.filter((c) => c.state === 'missed').length,
      note: last?.why ?? '',
      every: w.context.releasedAt ? watchEveryMs(d, w) : 0,
      runs: checks.slice(-RUNS_SHOWN).map((c) => {
        const said = c.output?.claims ?? [];
        const count = (verdict: string) => said.filter((x) => x.verdict === verdict).length;
        return {
          at: c.at,
          state: c.state,
          why: c.why,
          working: count('working'),
          notWorking: count('not_working'),
          unclear: count('unclear'),
          broke: c.output?.broke.length ?? 0,
        };
      }),
    },
    signins: signins.map((s) => ({ server: s.server, state: s.state, why: s.context.why })),
    next: {
      check: await d.jobs.next(`check-${w.id}`),
      release: await d.jobs.next(`release-${w.id}`),
    },
    budget: { wakes: w.context.wakes },
    noSignal: w.noSignal,
    summary: w.summary,
    log: w.log,
  };
}
