// What a case is for the companion's other parts: a case's copy of a conversation (is it mirrored, how far has it been
// copied) and when its thread is long enough for a summary. A case has no table of its own (its task, thread lines and
// review are the tasks feature's rows), so there is no repository; copying and summarizing are utils/mirror.ts and
// utils/summary.ts, run by the companion's loops.
import { Context, Effect, Layer } from 'effect';
import type { Task } from '../tasks/index.ts';
import * as mirror from './utils/mirror.ts';
import * as summary from './utils/summary.ts';

export class CasesService extends Context.Service<
  CasesService,
  {
    // the thread of the task is mirrored to a copy elsewhere
    readonly follows: (task: Task) => boolean;
    // [messages copied, messages in the thread] at the last sync
    readonly progress: (task: Task) => [number, number];
    // the thread of `count` messages needs a summary written
    readonly summaryDue: (task: Task, count: number) => boolean;
  }
>()('agentlab/cases/CasesService', {
  make: Effect.sync(() => ({
    follows: mirror.follows,
    progress: mirror.progress,
    summaryDue: summary.due,
  })),
}) {
  static readonly layer = Layer.effect(CasesService, CasesService.make);
}
