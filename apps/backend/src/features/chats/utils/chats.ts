// The agent's T3 chats as Docket's mention runs, pipeline steps and PR watches use them (tests replace them), on
// @agentlab/t3 through the app's T3 access.
import type { Tier } from '@agentlab/core/models';
import type { ChatRuns, Model, Tree, Turn } from '@agentlab/t3';
import { Effect } from 'effect';
import type { Ctx } from '@/core/agent-ctx.ts';
import type { RunApi } from '@/core/runner.ts';

export type { ChatRuns, Tree, Turn };
export type Sent = { ok: true } | { ok: false; why: string };

export interface Chats {
  // a new chat (on a tier's model, else T3's default): its thread, or why not
  start(project: string, title: string, message: string, tier?: Tier): Promise<{ thread: string } | { error: string }>;
  send(thread: string, message: string): Promise<Sent>; // not ok: why T3 did not take it
  running(thread: string): Promise<boolean>; // a run of it has no finished status yet
  runs(thread: string): Promise<ChatRuns>; // what T3's database shows of its runs and its workers'
  stop(thread: string): Promise<void>; // asks T3 to stop it: whether it did, only runs() shows
  // out of the owner's active list, still there to read, once no run of it is going (T3 unsettles it for a next message);
  // the agent's own records (mentions, runs, watches) settle the chats they opened this way when they are done
  settle(thread: string): Promise<void>;
}

function modelOf(tier: Tier | undefined): { model?: Model } {
  return tier ? { model: { kind: 'tier', tier } } : {};
}

export function realChats(ctx: Ctx, run: RunApi['promise']): Chats {
  const t3 = () => ctx.t3.client();
  return {
    start: (project, title, message, tier) =>
      run(
        t3()
          .start({ project, title, prompt: message, ...modelOf(tier) })
          .pipe(
            Effect.map((thread) => ({ thread })),
            Effect.catch((e) => Effect.succeed({ error: e.why })),
          ),
      ),
    send: (thread, message) =>
      run(
        t3()
          .message(thread, message)
          .pipe(
            Effect.as<Sent>({ ok: true }),
            Effect.catch((e) => Effect.succeed<Sent>({ ok: false, why: e.why })),
          ),
      ),
    running: (thread) => run(t3().running(thread)),
    runs: (thread) => run(t3().runs(thread)),
    stop: (thread) => run(t3().interrupt(thread)),
    settle: (thread) =>
      run(
        Effect.gen(function* settle() {
          if (yield* t3().running(thread)) return; // never while a turn is running
          yield* t3().settle(thread);
        }).pipe(Effect.ignore),
      ),
  };
}
