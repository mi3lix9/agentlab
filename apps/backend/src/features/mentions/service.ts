// A companion's @mention run on this agent: the Docket service's dispatch is noted at once, its job drives the run's
// machine (machine.ts), and a cancel of the job stops the run's chat. Only the owner's own words start a run. Each step
// of the job does one side effect and sends the machine its fact; what the agent provides (chats, link, queue) is
// reached through the MentionHost.
import { readJsonLoose } from '@agentlab/platform/files';
import { mkdir, rm } from '@agentlab/platform/files/fs';
import { waitOutUsageLimit } from '@agentlab/platform/queue';
import { errorText } from '@agentlab/platform/utils/text';
import type { DelayedError } from 'bullmq';
import { Context, Effect, Layer, Semaphore } from 'effect';
import { join } from 'node:path';
import { Stopping } from '@/core/stopping.ts';
import { seen } from '@/core/utils/chat-runs.ts';
import { briefs } from '@/features/briefs/index.ts';
import type { Chats } from '@/features/chats/index.ts';
import { MentionHostUnreachable, MentionRefused } from './errors.ts';
import {
  freshMention,
  mentionState,
  moveMention,
  reportOf,
  type MentionEvent,
  type MentionSnapshot,
} from './machine.ts';
import { MentionsRepository } from './repository.ts';
import { MentionHost } from './utils/host.ts';
import {
  commentCall,
  dispatchedRow,
  fromOwner,
  GIVE_UP_MS,
  handoff,
  INITIALIZED,
  initializeCall,
  MAX_CHATS,
  refusalOf,
  replyIn,
  rootOf,
  snapshotOf,
} from './utils/run.ts';
import type { Checkpoint, Companion, Mention, MentionFailure } from './utils/types.ts';

export class MentionsService extends Context.Service<
  MentionsService,
  {
    readonly fromOwner: (by: Mention['comment']['by']) => boolean;
    // noted as soon as the dispatch arrives, so a re-sent one is seen as the same
    readonly dispatched: (
      m: Pick<Mention, 'mentionId' | 'issue' | 'root' | 'comment' | 'companion'>,
    ) => Effect.Effect<void>;
    // the job: each step moves the run's machine on until it is over
    readonly run: (m: Mention, checkpoint: Checkpoint, cancelled?: AbortSignal) => Effect.Effect<void, MentionFailure>;
    // its job was cancelled: a run with a chat going stops it in a job of its own, one without fails at once
    readonly cancel: (m: Mention, by: string) => Effect.Effect<void, MentionFailure>;
    // the run's machine as its row keeps it (undefined: no such run)
    readonly stateOf: (mentionId: string) => Effect.Effect<MentionSnapshot | undefined>;
    // the chat of a run's job, which a cancel stops
    readonly chats: Chats;
  }
>()('agentlab/mentions/MentionsService') {
  static readonly make = Effect.gen(function* make() {
    const host = yield* MentionHost;
    const repo = yield* MentionsRepository;
    const stopping = yield* Stopping;
    const claiming = yield* Semaphore.make(1);
    const { ctx, chats, owners, companions } = host;
    let opening = 0; // chats being opened, not yet in the table as started
    // what the agent provides, which has no typed failure of its own
    const hosted = <A>(call: () => Promise<A>) =>
      Effect.tryPromise({ try: call, catch: (cause) => new MentionHostUnreachable({ message: errorText(cause) }) });
    const file = (mentionId: string) => handoff(ctx.paths.handoff, mentionId);
    const wait = () => stopping.pause(host.stopped, Math.max(host.pollMs, 1000));

    const stateOf = (mentionId: string) =>
      Effect.map(repo.get(mentionId), (row) => (row ? snapshotOf(row) : undefined));
    const dispatched = (m: Pick<Mention, 'mentionId' | 'issue' | 'root' | 'comment' | 'companion'>) =>
      repo.add(dispatchedRow(m, ctx.now()));

    // The machine takes event; its new state is kept, and told to the service when it shows there.
    const advance = (m: Mention, event: MentionEvent) =>
      Effect.gen(function* advance() {
        yield* dispatched(m);
        const before = (yield* stateOf(m.mentionId)) ?? freshMention();
        const after = yield* Effect.try({
          try: () => moveMention(before, event),
          catch: (error) => new MentionRefused({ message: errorText(error) }),
        });
        const state = mentionState(after);
        yield* repo.update(m.mentionId, {
          state,
          context: after.context,
          thread: after.context.thread,
          atMs: ctx.now(),
        });
        const told = reportOf(after);
        // its chat is out of the owner's active list once the mention is answered or failed, and no run of it is going
        const { thread: mine } = after.context;
        if (mine && state !== mentionState(before) && (state === 'answered' || state === 'failed'))
          yield* hosted(() => chats.settle(mine)).pipe(Effect.ignore);
        if (told && state !== mentionState(before)) {
          const { thread } = after.context;
          const extra = told.reason !== undefined ? { reason: told.reason.slice(0, 2000) } : thread ? { thread } : {};
          yield* hosted(() => host.report(m.mentionId, told.state, extra));
        }
        return after;
      });

    // Takes a slot when one is free; the count and the claim are one step, so none is taken twice.
    const claimSlot = claiming.withPermits(1)(
      Effect.gen(function* claimSlot() {
        if (opening + (yield* repo.atWork()) >= MAX_CHATS) return false;
        opening += 1;
        return true;
      }),
    );

    // The chat this companion already has in this thread, when it takes the follow-up.
    const earlier = (m: Mention) =>
      Effect.gen(function* earlier() {
        const thread = yield* repo.threadOf(rootOf(m), m.companion ?? '', m.mentionId);
        if (!thread) return '';
        const sent = yield* hosted(() => chats.send(thread, briefs.mentionFollowUp(m, file(m.mentionId))));
        return sent.ok ? thread : '';
      });

    const openChat = (m: Mention, who: Companion | undefined, checkpoint: Checkpoint) =>
      Effect.gen(function* openChat() {
        let thread = yield* earlier(m);
        if (!thread) {
          yield* mkdir(join(ctx.paths.handoff, 'mentions'), { recursive: true });
          const title = `@${who?.handle ?? ctx.env.agentId} on ${m.issue.identifier} ${m.issue.title}`;
          const text = briefs.mention(
            ctx.env,
            file(m.mentionId),
            m,
            who,
            companions.ownTools(ctx),
            companions.ownerHandle(ctx.env.owner),
          );
          const atMs = ctx.now();
          const open = hosted(() =>
            chats.start(ctx.env.workspace, title, text, who?.model === 'fast' ? 'quick' : undefined),
          ).pipe(
            Effect.tap((got) =>
              'thread' in got && who
                ? owners.startedForMention({ threadId: got.thread, mentionId: m.mentionId, personaId: who.id, atMs })
                : Effect.void,
            ),
          );
          const started = yield* owners.granting(open);
          if ('error' in started) {
            return yield* advance(m, { type: 'fail', why: `T3 did not start the chat: ${started.error}` });
          }
          thread = started.thread;
        }
        yield* hosted(() => checkpoint({ thread })); // the job's link to its chat, and the chat a cancel stops
        return yield* advance(m, { type: 'chat', thread, atMs: ctx.now() });
      });

    // Its chat: the thread's earlier one for this companion, else a new one in its role, once a usage limit lifts.
    const startChat = (m: Mention, checkpoint: Checkpoint) =>
      Effect.gen(function* startChat() {
        const who = m.companion ? yield* Effect.sync(() => companions.find(ctx, m.companion ?? '')) : undefined;
        if (m.companion && !who) {
          return yield* advance(m, { type: 'fail', why: `@${m.companion} is no companion of this agent any more` });
        }
        let until = yield* hosted(() => host.pausedUntil());
        while (until !== undefined) {
          // its slot is free until the reset; all `delayUntil` throws is a DelayedError, which the worker takes
          yield* Effect.tryPromise({ try: () => waitOutUsageLimit(until), catch: (error) => error as DelayedError });
          yield* wait();
          until = yield* hosted(() => host.pausedUntil());
        }
        while (!(yield* claimSlot)) yield* wait();
        return yield* openChat(m, who, checkpoint).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              opening -= 1;
            }),
          ),
        );
      });

    // Once its chat ended: the reply it handed over, else one reminder, then a failure; a chat going on past GIVE_UP_MS
    // is overdue.
    const answer = (m: Mention, run: MentionSnapshot) =>
      Effect.gen(function* answer() {
        const { thread, startedMs } = run.context;
        const movedOn = Effect.map(
          stateOf(m.mentionId),
          (now) => (now && mentionState(now) !== mentionState(run) ? now : undefined), // cancelled meanwhile
        );
        while (yield* hosted(() => chats.running(thread))) {
          const moved = yield* movedOn;
          if (moved) return moved;
          if (ctx.now() - startedMs > GIVE_UP_MS) return yield* advance(m, { type: 'overdue' });
          yield* stopping.pause(host.stopped, host.pollMs);
        }
        yield* stopping.going(host.stopped);
        const moved = yield* movedOn;
        if (moved) return moved;
        const reply = replyIn(yield* Effect.sync(() => readJsonLoose(file(m.mentionId))));
        if (reply) {
          const replied = yield* advance(m, { type: 'replied', reply });
          yield* rm(file(m.mentionId), { force: true });
          return replied;
        }
        if (mentionState(run) === 'started') {
          yield* hosted(() => chats.send(thread, briefs.waitingFor('Docket', file(m.mentionId))));
        }
        return yield* advance(m, { type: 'ended_silent' });
      });

    // An overdue or cancelled run's chat is stopped, one fact for its machine per pass, each read from T3 or its stop
    // call. stopping: T3's database is read, and a chat it shows running is sent a stop (interrupt_sent, or
    // interrupt_failed with T3's error), else it settled (chat_settled); confirming: it is read again after checkMs
    // (chat_settled, or still_running). A stop sent again waits retryMs; the machine says when the run is stuck.
    const stopChat = (m: Mention, run: MentionSnapshot) =>
      Effect.gen(function* stopChat() {
        const { thread, halts = 0, checks = 0 } = run.context;
        const confirming = mentionState(run) === 'confirming';
        if (confirming) yield* stopping.pause(host.stopped, host.checkMs[checks] ?? host.retryMs);
        else if (halts) yield* stopping.pause(host.stopped, host.retryMs);
        const runs = yield* hosted(() => chats.runs(thread));
        const saw = seen('the chat', thread, runs);
        if (!runs.going.length) return yield* advance(m, { type: 'chat_settled', why: saw });
        if (confirming) return yield* advance(m, { type: 'still_running', why: saw });
        return yield* hosted(() => chats.stop(thread)).pipe(
          Effect.matchEffect({
            onFailure: (error) => advance(m, { type: 'interrupt_failed', why: error.message }),
            onSuccess: () => advance(m, { type: 'interrupt_sent', why: 'T3 took the stop' }),
          }),
        );
      });

    // The reply as the companion's comment in the asking thread, through the chat's own MCP session with the service.
    const post = (m: Mention, run: MentionSnapshot) =>
      Effect.gen(function* post() {
        const { thread, reply } = run.context;
        yield* hosted(() => host.mcp(thread, m.companion, initializeCall(m.mentionId)));
        yield* hosted(() => host.mcp(thread, m.companion, INITIALIZED));
        const out = yield* hosted(() => host.mcp(thread, m.companion, commentCall(m, reply)));
        const why = refusalOf(out);
        if (why !== undefined) return yield* advance(m, { type: 'fail', why: `Docket did not take the reply: ${why}` });
        return yield* advance(m, { type: 'posted' });
      });

    return {
      fromOwner: (by) => fromOwner(ctx.env.owner, by),
      dispatched,
      run: (m, checkpoint, cancelled) =>
        Effect.gen(function* run() {
          yield* stopping.going(host.stopped);
          let state = (yield* stateOf(m.mentionId)) ?? freshMention();
          for (;;) {
            if (cancelled?.aborted) return; // cancel() took the run over
            yield* stopping.going(host.stopped);
            switch (mentionState(state)) {
              case 'dispatched':
                state = yield* startChat(m, checkpoint);
                break;
              case 'started':
              case 'reminded':
                state = yield* answer(m, state);
                break;
              case 'replied':
                state = yield* post(m, state);
                break;
              case 'stopping':
              case 'confirming':
                state = yield* stopChat(m, state);
                break;
              case 'answered':
              case 'failed':
              case 'stuck':
                return;
            }
          }
        }),
      cancel: (m, by) =>
        Effect.gen(function* cancel() {
          const run = yield* stateOf(m.mentionId);
          if (!run?.can({ type: 'cancel', by })) return;
          const after = yield* advance(m, { type: 'cancel', by });
          if (mentionState(after) === 'stopping') yield* hosted(() => host.stopping(m));
        }),
      stateOf,
      chats,
    } satisfies MentionsService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(MentionsRepository.layer, Stopping.layer)),
  );
}
