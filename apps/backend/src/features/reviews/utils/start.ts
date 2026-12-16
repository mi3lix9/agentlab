// Starting the reviews in the companion: it registers what the code needs of it, once, then its job handlers and the end of
// a review's chat turn.
import { rerunEnded } from './finish.ts';
import { handoverHandler } from './handovers.ts';
import { jobs, tasks, useCompanion, type Companion } from './host.ts';
import { reviewHandlers } from './run.ts';

let started = false;

export function startReviews(companion: Companion): void {
  useCompanion(companion);
  if (started) return;
  started = true;
  jobs.register(...reviewHandlers, handoverHandler);
  tasks.onTurnEnd(rerunEnded);
}
