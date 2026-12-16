// A Docket run's reconciler: one `docket-tick` job at a time per run reads what T3's database, the run's hand-over
// files, its companion hand-over and GitHub show, turns it into the machines' events (its chat's turn, then the run)
// and applies them. It never waits on anything: it says when it wants to look again. A restart anywhere is a tick
// that comes later; it reads the same rows and decides the same. A read that fails (T3 restarting, GitHub down) is a
// look again soon, never a move.
import { join } from 'node:path';
import { Effect } from 'effect';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { CONTINUES, haltOf, needsOk, stageOf, stuckOf, type PipelineEvent } from '@/features/runs/machine.ts';
import { coveredBy, readPlan, readReview, readWork } from './handoff.ts';
import { follow, observed, restoreTurn, saveTurn } from '@/features/runs/turn.machine.ts';
import { repoFolder } from '@agentlab/core/docket-repo';
import { HALT_CHECK_MS, type RunWait, type Stage } from '@agentlab/core/docket-model';
import { ladderLine } from '@agentlab/platform/review/triage';
import { RunsFolderService } from '@/features/runs/folder.service.ts';
import { RunsRepository } from '@/features/runs/repository.ts';
import { readJsonLoose } from '@agentlab/platform/files';
import { isRecord } from '@agentlab/platform/utils/json';
import { seen } from '@/core/utils/chat-runs.ts';
import { handoverOver, ReviewsService } from '@/features/reviews/index.ts';
import {
  chatOf,
  folder,
  CI_WAITS,
  holdText,
  lowRisk,
  resumeTo,
  RESTART_GRACE_MS,
  risky,
  type Change,
  type Brief,
  type Dispatch,
  type Facts,
  type Loaded,
  type PipelineDeps,
  type Report,
} from './pipeline.ts';
import { pick } from '@/features/workspace/index.ts';
import { chatsOf } from './effects.ts';
import type { GitHubFailed, IssueGone, LinkDown, T3Unreachable } from '@/features/runs/errors.ts';
import { issueOf } from './issue.ts';
import { handled, set } from './log.ts';
import { fail } from './owner-events.ts';
import { earlier } from './resume.ts';
import { Deps, locked, nowMs, prState, T3, type Link, type Services } from '@/features/runs/utils/services.ts';
import { apply, load, note, patch } from './moves.ts';

export const HELD_LOOK_MS = 60_000; // a held run looks for its chat running again this often (a cheap read)
const OWNER_LOOK_MS = 5 * 60_000; // a run waiting on its owner's answer looks again this often (their call kicks it)
const MERGE_LOOK_MS = 60_000; // a PR waiting to merge is looked at this often
const REVIEW_STOPPED_TEXT =
  'You stopped the review, so Docket left it alone. Nudge it to have it reviewed again, or stop the run.';

type Look = Effect.Effect<number | undefined, T3Unreachable | GitHubFailed | LinkDown, Services>;

// One look at the run; when to look again (ms from now), or undefined when nothing will change without its owner.
export function tick(runId: string): Effect.Effect<number | undefined, never, Services> {
  return locked(
    `tick:${runId}`,
    Effect.gen(function* tick() {
      const d = yield* Deps;
      const run = yield* load(runId);
      if (!run) return undefined;
      yield* set({
        run: { id: runId, attempt: run.snapshot.context.attempt },
        issue: { key: run.dispatch.issue.identifier },
        stage: { from: stageOf(run.snapshot) },
      });
      const next = yield* ticked(d, runId, run).pipe(
        Effect.catch((e: T3Unreachable | GitHubFailed | LinkDown) =>
          handled(e, 'looks again soon').pipe(Effect.as(d.pollMs)),
        ),
      );
      yield* set({ next: { inMs: next ?? null } });
      return next;
    }),
  );
}

function ticked(d: PipelineDeps, runId: string, run: Loaded): Look {
  switch (stageOf(run.snapshot)) {
    case 'queued':
      return queued(d, runId, run);
    case 'planning':
    case 'working':
    case 'fixing':
    case 'reviewing':
      return chatStage(d, runId, run);
    case 'pr_open':
      return Effect.succeed(d.pollMs); // its prReady effect moves it on
    case 'merge_ok':
      return mergeOk(runId, run);
    case 'merging':
      return Effect.succeed(MERGE_LOOK_MS);
    case 'plan_ok':
    case 'blocked':
      return Effect.succeed(OWNER_LOOK_MS);
    case 'stopping':
    case 'failed':
      return halting(d, runId, run);
    case 'stopped':
    case 'merged':
      return Effect.succeed(undefined);
  }
}

// --- queued ----------------------------------------------------------------------------------------------------------

function queued(d: PipelineDeps, runId: string, run: Loaded): Look {
  return Effect.gen(function* queued() {
    const now = yield* nowMs;
    const until = yield* Effect.promise(() => d.pausedUntil());
    if (until !== undefined && until > now) {
      yield* queuedWait(runId, run, { why: 'usage', until, ahead: 0 });
      return Math.min(until - now, 5 * MINUTE_MS); // the limit may lift early
    }
    const back = yield* earlier(runId, run.dispatch);
    if (back) {
      const to = resumeTo(back);
      const facts = back.facts;
      const words = { plan: 'its plan, for your OK', work: 'the work', review: 'its review' }[to];
      const plan = facts.plan.map((s, n) => `${n + 1}. ${s}`).join('\n');
      yield* apply(
        runId,
        { type: 'resumed', to },
        {
          detail: `Back in the chat that holds its plan, to ${words}`,
          picked: facts.picked,
          ask: { kind: 'plan', text: `Risk: ${facts.risk}. ${facts.reasons.join('; ')}\n\n${plan}`.slice(0, 4000) },
        },
        (f, chats) => {
          const { project, picked, plan: steps, parts, risk, reasons, touches } = facts;
          Object.assign(f, { project, picked, plan: steps, parts, risk, reasons, touches, resumed: true });
          Object.assign(f, { approved: back.approved, turns: {}, holding: '' });
          Object.assign(chats, { work: back.thread, plan: '' }); // its plan is in the chat it went back to
          f.branch = facts.branch; // its chat's worktree stays on it, whatever the issue is called now
          if (to === 'review') Object.assign(f, { pr: facts.pr, handed: 'complete' });
        },
        'queued',
      );
      return d.pollMs;
    }
    if (run.dispatch.resume) {
      yield* fail(runId, 'Nothing to resume: the chat that held its plan is gone. Start it instead.');
      return undefined;
    }
    const found = yield* projectOf(d, runId, run.dispatch).pipe(
      Effect.catchTag('IssueGone', () =>
        Effect.succeed({ error: 'Docket has no issue to give for this run: start the card again.' }),
      ),
    );
    if ('error' in found) {
      yield* fail(runId, found.error);
      return undefined;
    }
    yield* apply(
      runId,
      { type: 'begin' },
      { picked: found.why },
      (f) => {
        Object.assign(f, { project: found.folder, picked: found.why, note: '', plan: [], parts: [], approved: false });
        f.holding = '';
      },
      'queued',
    );
    return d.pollMs;
  });
}

// A chat stage while a usage limit holds the agent (its work, fix or review chat, or the companion's review chat):
// the limit and when it lifts (`limit`, epoch ms; undefined: none holds it), told to Docket on its own so the stage's
// detail and ask stay, and cleared once it lifts.
function usageWait(runId: string, run: Loaded, limit: number | undefined): Effect.Effect<void, never, Services> {
  const stage = stageOf(run.snapshot);
  const key = limit === undefined ? '' : `${stage} usage ${limit}`;
  if (run.facts.wait === key) return Effect.void;
  const clear = (f: Facts) => {
    f.wait = key;
  };
  // a wait another stage told, cleared on Docket by the move on, needs no report of its own
  if (!key && !run.facts.wait.startsWith(`${stage} `)) return patch(runId, clear).pipe(Effect.ignore);
  return note(runId, { wait: limit === undefined ? null : { why: 'usage', until: limit, ahead: 0 } }, clear);
}

// A queued run's wait, told to Docket each time it changes.
function queuedWait(runId: string, run: Loaded, wait: RunWait): Effect.Effect<void, never, Services> {
  const key = `${wait.why} ${wait.until} ${wait.ahead}`;
  if (run.facts.wait === key) return Effect.void;
  return note(runId, { detail: `attempt ${run.snapshot.context.attempt}`, wait }, (f) => {
    f.wait = key;
  });
}

// The workspace folder the run works in: the one the board's (or the issue's project's) repository names, else the
// agent's pick and why (repos.ts); an error, for the run's failure, when there is none. The pick reads the issue from
// Docket, and a Docket that does not answer fails with LinkDown (the run stays queued and looks again).
export function projectOf(
  d: PipelineDeps,
  runId: string,
  dispatch: Dispatch,
): Effect.Effect<{ folder: string; why: string } | { error: string }, LinkDown | IssueGone, RunsRepository | Link> {
  return Effect.gen(function* projectOf() {
    const history = yield* (yield* RunsRepository).projectsOnBoard(runId, dispatch.issue.board.id);
    const issue = dispatch.settings.repo ? undefined : yield* issueOf(runId, dispatch);
    return yield* Effect.promise(() => projectIn(d, dispatch, history, issue));
  });
}

async function projectIn(
  d: PipelineDeps,
  dispatch: Dispatch,
  history: string[],
  issue: Brief | undefined, // none when the settings name the repository
): Promise<{ folder: string; why: string } | { error: string }> {
  const repos = await d.workspace.repos();
  const where = d.ctx.env.workspace;
  const listed = repos.map((r) => r.folder).join(', ') || 'none';
  const set = dispatch.settings.repo ?? '';
  if (set) {
    const found = repoFolder(set, repos);
    if (found) return { folder: found, why: '' };
    return {
      error: `The repository set for it, ${set}, is not in ${where} (there: ${listed}). Clone it there or change the setting.`,
    };
  }
  const hints = (dispatch as Partial<Dispatch>).hints ?? { comments: [], links: [] }; // none on a run from before them
  const picked = issue && (await pick(d.workspace, (prompt) => d.ask(prompt), { issue, hints, history }));
  if (picked) return picked;
  return {
    error: `Couldn't tell which repository this is for (in ${where}: ${listed}). Name a file or the repository in the issue, or set the board's repository.`,
  };
}

// --- a chat stage ----------------------------------------------------------------------------------------------------

function chatStage(d: PipelineDeps, runId: string, run: Loaded): Look {
  return Effect.gen(function* chatStage() {
    const stage = stageOf(run.snapshot);
    const now = yield* nowMs;
    const until = yield* Effect.promise(() => d.pausedUntil());
    const limit = until !== undefined && until > now ? until : undefined;
    yield* usageWait(runId, run, limit);
    if (stage === 'reviewing' && run.facts.holding) return yield* holding(d, runId, run);
    if (stage === 'reviewing' && run.facts.reviewBy === 'companion')
      return yield* companionReview(d, runId, run, limit);
    const thread = chatOf(run);
    if (!thread) return d.pollMs; // its chat's start is owed
    const t3 = yield* T3;
    const saw = yield* t3.turn(thread);
    // a cut that may be a restart whose new start T3 has not written yet: wait for T3 to come back
    const restarted = yield* t3.restarted;
    if (d.ctx.t3.endedBy(saw, restarted, now) === 'unsure') return d.pollMs;
    const before = restoreTurn(run.facts.turns[thread]);
    const key = before.context.key;
    const landed = before.value === 'owed' && key !== '' && (yield* t3.landed([key])).has(key);
    const turn = follow(before, observed(before, { state: saw.state, run: saw.run, landed, gone: saw.gone !== '' }));
    yield* set({ chat: { thread }, turn: { state: String(turn.value), run: turn.context.run } });
    if (turn !== before) {
      yield* patch(runId, (f) => {
        f.turns[thread] = saveTurn(turn);
      }).pipe(Effect.ignore);
    }
    const ctx = run.snapshot.context;
    const stuck = stuckOf(run.snapshot);
    const event = (e: PipelineEvent, report: Report = {}, change?: Change) => apply(runId, e, report, change, stage);
    const hold = (why: 'owner' | 'gone', said: string) => {
      const text = holdText(why, stage, d.stallMs);
      return event({ type: 'stalled', why }, { detail: text, ask: { kind: 'stalled', text } }, (f) => {
        f.note = said;
      });
    };

    if (turn.value === 'gone') {
      if (!stuck) yield* hold('gone', 'the chat was archived or deleted in T3');
      return undefined;
    }
    const unread = run.facts.read[thread] !== turn.context.run;
    const ranSince = (turn.value === 'finished' || turn.value === 'failed') && unread;
    const fileThere = unread && Object.keys(handedFile(d, runId, fileOf(stage))).length > 0;
    if (stuck) {
      // held: the chat moved by itself (its owner wrote in it, a limit's resume), ran a turn since, or handed its file
      // over, and the run follows it sending nothing; a held message T3 refused waits for the owner's Nudge
      const heldMs = run.facts.heldMs;
      const going = ctx.hold === 'quiet' ? saw.activity > heldMs : ctx.hold !== 'refused' && turn.value === 'running';
      const ranSinceHeld = ranSince && saw.ended > heldMs;
      if (ctx.hold !== 'refused' && (going || ranSinceHeld || fileThere)) {
        yield* event({ type: 'released' }, { detail: 'the chat went on by itself' }, (f) => {
          f.note = '';
          f.activeMs = now;
        });
        return d.pollMs;
      }
      return HELD_LOOK_MS;
    }
    if (fileThere && (turn.value === 'owner_stopped' || turn.value === 'cut')) {
      // it handed over before the stop or the cut: read like any other (the completion guard checks it is whole)
      yield* handedOver(d, runId, run, thread, turn.context.run);
      return d.pollMs;
    }
    if (turn.value === 'owner_stopped') {
      // final: the run holds and sends nothing until its owner's Nudge or Resume
      yield* hold('owner', 'the owner stopped the chat');
      return HELD_LOOK_MS;
    }
    if (turn.value === 'cut') {
      // T3 continues a turn its restart cut by itself, mostly: the run says carry on only after its grace
      if (now < restarted + RESTART_GRACE_MS) return d.pollMs;
      if (ctx.continues < CONTINUES) {
        yield* event({ type: 'cut' }, { detail: 'T3 restarted in the middle of the turn: told it to carry on' });
        return d.pollMs;
      }
      // cut again and again: its owner decides
      const text = holdText('restart', stage, d.stallMs);
      yield* event({ type: 'cut' }, { detail: text, ask: { kind: 'stalled', text } }, (f) => {
        f.note = 'T3 restarts kept cutting the chat';
      });
      return HELD_LOOK_MS;
    }
    if (ranSince) {
      yield* handedOver(d, runId, run, thread, turn.context.run);
      return d.pollMs;
    }
    // the stall watch: a chat that runs (or waits for a message the run owes it) but shows nothing for stallMs
    if (turn.value === 'running' || turn.value === 'owed' || turn.value === 'idle') {
      if (limit !== undefined) {
        yield* patch(runId, (f) => {
          f.activeMs = Math.max(f.activeMs, limit); // a chat the limit stopped goes on after the reset
        }).pipe(Effect.ignore);
        return d.pollMs;
      }
      if (now - Math.max(run.facts.activeMs, saw.activity) >= d.stallMs) {
        const text = holdText('quiet', stage, d.stallMs);
        const chat = stage === 'reviewing' ? 'the review chat' : 'the chat';
        yield* event({ type: 'stalled', why: 'quiet' }, { detail: text, ask: { kind: 'stalled', text } }, (f) => {
          f.note = `${chat} went quiet`;
        });
        return HELD_LOOK_MS;
      }
    }
    return d.pollMs;
  });
}

function fileOf(stage: Stage): string {
  return stage === 'reviewing' ? 'review.json' : 'card.json';
}

function handedFile(d: PipelineDeps, runId: string, name: string): Record<string, unknown> {
  const got = readJsonLoose(join(folder(d, runId), name));
  return isRecord(got) ? got : {};
}

// The chat's turn finished: what it handed over moves the run (a question, the plan, the work, the fixes, the
// verdict), or it is sent back or reminded, then the owner asked. Read once per settled run of the chat.
function handedOver(
  d: PipelineDeps,
  runId: string,
  run: Loaded,
  thread: string,
  turnRun: string,
): Effect.Effect<void, GitHubFailed, Services> {
  return Effect.gen(function* handedOver() {
    const stage = stageOf(run.snapshot);
    const name = fileOf(stage);
    const got = handedFile(d, runId, name);
    const read = (f: Facts) => {
      f.read[thread] = turnRun;
    };
    const event = (e: PipelineEvent, report: Report = {}, change?: Change) =>
      apply(
        runId,
        e,
        report,
        (f, chats) => {
          read(f);
          change?.(f, chats);
        },
        stage,
      );
    const what = { planning: 'its plan', working: 'its work', fixing: 'its fixes', reviewing: 'its verdict' }[
      stage as 'planning'
    ];
    const missing = {
      detail: `The chat ended without handing over ${what}: reminded it`,
      ask: { kind: 'question' as const, text: `The chat ended without handing over ${what} twice. Answer to go on.` },
    };
    // taken: it is on the issue now
    const folders = yield* RunsFolderService;
    const done = folders.remove(join(folder(d, runId), name));

    const asked = typeof got['question'] === 'string' ? got['question'].trim() : '';
    if (asked) {
      yield* event({ type: 'question' }, { ask: { kind: 'question', text: asked.slice(0, 4000) } }, (f) => {
        f.note = asked.slice(0, 300);
      });
      return yield* done;
    }
    if (stage === 'planning') {
      const plan = readPlan(got);
      if (plan.outcome !== 'complete') {
        yield* event({ type: 'handed', outcome: 'missing' }, missing);
        return;
      }
      const p = plan.plan;
      const parts = plan.parts;
      const facts = { ...run.facts, plan: p.plan, risk: p.risk, reasons: p.reasons, touches: p.touches, parts };
      const numbered = p.plan.map((s, n) => `${n + 1}. ${s}`).join('\n');
      const split = parts.length
        ? `\n\nIn ${parts.length} pull requests (the later ones become sub-issues on your OK):\n` +
          parts.map((x, i) => `${i + 1}. ${x.title}: steps ${x.steps.join(', ')}`).join('\n')
        : '';
      const why = p.reasons.length ? `: ${p.reasons.join('; ')}` : '';
      yield* event(
        { type: 'planned', risky: risky(facts), split: parts.length > 1 },
        {
          detail: `Plan (risk ${p.risk}${why})\n${numbered}${split}`.slice(0, 2000),
          ask: { kind: 'plan', text: `Risk: ${p.risk}. ${p.reasons.join('; ')}\n\n${numbered}${split}`.slice(0, 4000) },
        },
        (f, chats) => {
          Object.assign(f, { plan: p.plan, risk: p.risk, reasons: p.reasons, touches: p.touches, parts });
          chats.plan = ''; // the plan is in the work chat it was read in
          f.approved = !needsOk(run.snapshot.context.settings, risky(facts));
        },
      );
      return yield* done;
    }
    if (stage === 'working' || stage === 'fixing') {
      const covers = coveredBy(run.facts.plan, run.facts.parts);
      const work = readWork(got, run.facts.plan, covers, stage === 'working' ? 'work' : 'fix');
      if (work.outcome === 'missing') {
        yield* event({ type: 'handed', outcome: 'missing' }, missing);
        return;
      }
      if (work.outcome === 'partial') {
        // the completion guard: never taken while a plan step is neither done nor moved
        const left = work.missing.join('; ');
        yield* set({ decision: { why: `hand-over incomplete: ${work.missing.length} step(s) left` } });
        yield* event(
          { type: 'handed', outcome: 'partial', missing: work.missing },
          {
            detail: `The hand-over leaves out: ${left}. Sent it back.`.slice(0, 2000),
            ask: { kind: 'question', text: `The hand-over still leaves out: ${left}. Answer to go on.`.slice(0, 4000) },
          },
        );
        return yield* done;
      }
      if (work.outcome !== 'complete') return;
      const change = (f: Facts) => {
        Object.assign(f, { pr: work.pr.url ? work.pr : { ...work.pr, url: f.pr?.url ?? '' }, note: '' });
        f.branch ||= `docket/${run.dispatch.issue.identifier.toLowerCase()}`;
        if (stage === 'working') Object.assign(f, { handed: 'complete', moved: work.moved });
      };
      const moved = work.moved.length ? ` Moved: ${work.moved.map((m) => `${m.step} to ${m.issue}`).join(', ')}.` : '';
      if (stage === 'fixing') {
        yield* event({ type: 'fixed' }, { detail: `round ${run.snapshot.context.rounds} fixed` }, change);
      } else {
        const pr = work.pr;
        yield* event({ type: 'pr_opened' }, { detail: `${pr.repo}#${pr.number}${moved}`, pr }, change);
      }
      return yield* done;
    }
    // reviewing, in the agent's own review chat
    const review = readReview(got);
    if (review.outcome !== 'complete') {
      yield* event({ type: 'handed', outcome: 'missing' }, missing);
      return;
    }
    yield* reviewed(runId, run, review.verdict, review.summary, (f) => {
      read(f);
      if (f.reviewPlan && review.advised > 0) f.reviewPlan = { ...f.reviewPlan, advised: review.advised };
      if (f.reviewPlan && review.escalations.length) {
        f.reviewPlan = { ...f.reviewPlan, escalations: review.escalations };
      }
      f.review = {
        summary: review.summary,
        findings: review.findings,
        url: '',
        head: '',
        open: review.findings.length,
      };
    });
    yield* done;
  });
}

// A verdict moves the run. Only an approval with no open finding and CI not failing goes to the merge (its ask says what
// GitHub shows of the PR); with CI still running it holds until CI is done (`holding`). Findings left open and failing
// CI go to a fix round, or to the owner once the rounds ran out; changes asked, the same.
function reviewed(
  runId: string,
  run: Loaded,
  verdict: 'approve' | 'changes',
  summary: string,
  change: (f: Facts) => void,
): Effect.Effect<void, GitHubFailed, Services> {
  return Effect.gen(function* reviewed() {
    const after = structuredClone(run.facts); // the ladder line says what this verdict adds (who advised)
    change(after);
    const open = after.review.open;
    const plan = after.reviewBy === 'agent' ? after.reviewPlan : null;
    const read = prState(run.facts);
    const pr = verdict === 'approve' ? yield* read : yield* read.pipe(Effect.orElseSucceed(() => undefined));
    const ci = pr?.ci ?? '';
    const clean = verdict === 'approve' && open === 0;
    const ladder = plan ? `\n${ladderLine(plan)}` : '';
    if (clean && ci === 'running') {
      const detail = `Review: approved. ${summary}${ladder}\nCI is still running: the merge waits for it`;
      yield* note(runId, { detail: detail.slice(0, 2000) }, (f) => {
        change(f);
        Object.assign(f, { holding: 'ci', ciLooks: 0, ci, autoTried: false });
        if (!f.review.head) f.review.head = pr?.head ?? '';
      });
      return;
    }
    const failing = ci === 'failing';
    const word = verdict === 'changes' ? 'Review: changes asked.' : `Review: approved${open ? `, ${open} open` : ''}.`;
    const said = `${word} ${summary}${ladder}${failing && verdict === 'approve' ? '\nCI is failing' : ''}`;
    const name = run.facts.pr ? `${run.facts.pr.repo}#${run.facts.pr.number}` : 'it';
    const rounds = run.snapshot.context.rounds;
    const left = [
      verdict === 'changes' && 'changes asked',
      open > 0 && `${open} open finding${open === 1 ? '' : 's'}`,
      failing && 'CI failing',
    ].filter(Boolean);
    const ask =
      clean && !failing
        ? {
            kind: 'merge' as const,
            text: `Merge ${name}? The review approved it with no open findings, ${ci === 'passing' ? 'CI is green' : 'there is no CI'}, risk ${run.facts.risk}, ${pr?.files.length ?? 0} files changed.`,
          }
        : {
            kind: 'question' as const,
            text: `Still ${left.join(' and ')} after ${rounds} fix rounds: take a look, then answer to go on.`,
          };
    yield* apply(
      runId,
      { type: 'reviewed', verdict, open, ciFailing: failing },
      { detail: said.slice(0, 2000), ask },
      (f) => {
        change(f);
        // the agent's own review chat read the PR as it was at the verdict
        if (verdict === 'approve' && !f.review.head) f.review.head = pr?.head ?? '';
        Object.assign(f, { ci, failing: pr?.failing ?? [], holding: '', autoTried: false });
      },
      'reviewing',
    );
  });
}

// An approved review with nothing open whose merge ask waits for CI: looked at each minute until CI is done, then it
// goes on as a verdict just read (green or none: the merge ask; failing: a CI fix round). A CI that never finishes
// is the owner's to look at, after CI_WAITS looks.
function holding(d: PipelineDeps, runId: string, run: Loaded): Look {
  return Effect.gen(function* holding() {
    const pr = yield* prState(run.facts);
    if (pr?.ci === 'running') {
      if (run.facts.ciLooks < CI_WAITS) {
        yield* patch(runId, (f) => {
          f.ciLooks += 1;
        }).pipe(Effect.ignore);
        return MERGE_LOOK_MS;
      }
      const text = `CI has not finished in ${CI_WAITS} minutes: take a look, then answer to go on.`;
      yield* apply(
        runId,
        { type: 'question' },
        { detail: text, ask: { kind: 'question', text } },
        (f) => {
          Object.assign(f, { holding: '', note: text });
        },
        'reviewing',
      );
      return OWNER_LOOK_MS;
    }
    yield* reviewed(runId, run, 'approve', run.facts.review.summary, () => undefined);
    return d.pollMs;
  });
}

// The companion's review: its answer, or the agent's own review chat when it refused, was withdrawn (its owner
// stopped it), or is late (not picked up within pickupMs, or no answer within companionWaitMs of picking it up, not
// counting the time a usage limit held it: `limit`).
function companionReview(d: PipelineDeps, runId: string, run: Loaded, limit: number | undefined): Look {
  return Effect.gen(function* companionReview() {
    const ctx = run.snapshot.context;
    const id = `${runId}-a${ctx.attempt}-r${ctx.rounds}-review`;
    const reviews = yield* ReviewsService;
    let row = yield* reviews.get(id);
    if (!row) return d.pollMs; // its startReview effect makes it
    if (!handoverOver(row.state)) {
      const now = yield* nowMs;
      const looked = run.facts.limitLookedMs || now;
      const held = run.facts.limitHeldMs + (limit !== undefined ? now - looked : 0);
      yield* patch(runId, (f) => {
        f.limitHeldMs = held;
        f.limitLookedMs = now;
      }).pipe(Effect.ignore);
      const late =
        row.state === 'open'
          ? now - row.createdMs >= d.pickupMs &&
            `the companion did not pick it up within ${Math.round(d.pickupMs / MINUTE_MS)} minutes`
          : now - (row.takenMs ?? row.createdMs) - held >= d.companionWaitMs && 'no answer from the companion';
      if (!late) return d.pollMs;
      row = yield* reviews.refuse(row, late, now);
    }
    if (row.state === 'withdrawn') {
      // the owner stopped the review: final, so the run holds; their Nudge hands the PR over again
      if (stuckOf(run.snapshot)) return HELD_LOOK_MS;
      const text = REVIEW_STOPPED_TEXT;
      yield* apply(
        runId,
        { type: 'stalled', why: 'owner' },
        { detail: text, ask: { kind: 'stalled', text } },
        (f) => {
          f.note = 'the owner stopped the companion review';
        },
        'reviewing',
      );
      return HELD_LOOK_MS;
    }
    if (row.state === 'done' && (row.verdict === 'approve' || row.verdict === 'changes')) {
      const { summary, url, head, findings } = row;
      yield* reviewed(runId, run, row.verdict, summary, (f) => {
        f.review = { summary, findings: [], url, head, open: findings }; // they are on GitHub, in its published review
      });
      return d.pollMs;
    }
    // it can't review (no GitHub App, its review ended without publishing, or it was stopped): the agent's own chat does
    yield* apply(
      runId,
      { type: 'review_fallback' },
      { detail: `The companion did not review it: ${row.problem || row.state}`.slice(0, 2000) },
      (f) => {
        f.reviewBy = 'agent';
      },
      'reviewing',
    );
    return d.pollMs;
  });
}

// --- merging ---------------------------------------------------------------------------------------------------------

// An approved PR: merged on GitHub meanwhile, or alone under the low_risk rule; else it waits for the owner's answer
// (or, under `never`, for them to merge it on GitHub).
function mergeOk(runId: string, run: Loaded): Look {
  return Effect.gen(function* mergeOk() {
    const pr = yield* prState(run.facts);
    if (pr?.state === 'MERGED') {
      yield* apply(
        runId,
        { type: 'merged' },
        { detail: 'merged on GitHub' },
        (f) => {
          f.note = '';
        },
        'merge_ok',
      );
      return MERGE_LOOK_MS;
    }
    const rule = run.snapshot.context.settings.merge;
    if (rule === 'low_risk' && !run.facts.autoTried) {
      const lowRiskNow = lowRisk(run.facts, run.snapshot.context.verdict, pr);
      yield* patch(runId, (f) => {
        f.autoTried = true;
        f.ci = pr?.ci ?? '';
      }).pipe(Effect.ignore);
      if (run.snapshot.can({ type: 'auto_merge', lowRisk: lowRiskNow })) {
        const detail = 'merge: low risk, review approved, CI green';
        yield* apply(runId, { type: 'auto_merge', lowRisk: lowRiskNow }, { detail }, undefined, 'merge_ok');
      }
    }
    if (rule === 'never' && !run.facts.note.startsWith('Ready to merge')) {
      const link = run.facts.pr?.url || (run.facts.pr ? `${run.facts.pr.repo}#${run.facts.pr.number}` : '');
      const said = `Ready to merge: merge it on GitHub (${link}).`;
      yield* note(runId, { detail: said }, (f) => {
        f.note = said;
      });
    }
    return MERGE_LOOK_MS;
  });
}

// --- halting ---------------------------------------------------------------------------------------------------------

// A stopping or failed run whose stop T3 took: T3 is read after each of HALT_CHECK_MS until its chats show settled.
function halting(d: PipelineDeps, runId: string, run: Loaded): Look {
  return Effect.gen(function* halting() {
    const state = haltOf(run.snapshot);
    if (state === 'requesting') return MERGE_LOOK_MS; // its haltChats effect moves it on
    if (state !== 'confirming') return undefined;
    const now = yield* nowMs;
    if (now < run.facts.haltReadMs) return run.facts.haltReadMs - now;
    const read = yield* chatsOf(run);
    const going = read.filter((c) => c.runs.going.length);
    const stage: Stage = stageOf(run.snapshot);
    const saw = (list: typeof read) => list.map((c) => seen(c.name, c.thread, c.runs)).join('; ');
    const checks = run.snapshot.context.checks;
    const event: PipelineEvent = going.length
      ? { type: 'still_running', why: saw(going) }
      : { type: 'chats_settled', why: saw(read) || 'the run started no T3 chat' };
    yield* apply(
      runId,
      event,
      { detail: run.facts.ended },
      (f) => {
        f.haltReadMs = now + (HALT_CHECK_MS[checks + 1] ?? HALT_CHECK_MS[0]);
      },
      stage,
    );
    return d.pollMs;
  });
}
