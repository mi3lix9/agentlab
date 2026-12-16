// The companion's 1.5 s pass, as far as the reviews go.
import { stacksTick } from './ask.ts';
import { keepPosted, tidy } from './card.ts';
import { followEnded, followReruns, settle } from './finish.ts';
import { recordRefusals } from './guard.ts';
import { wakeHeld } from './request.ts';
import { declineQueued, requeueLost } from './run.ts';
import { resumePublishing } from './publish.ts';
import { keepSlots, markSlotWaits, useSlots } from './slots.ts';

// The 1.5 s pass's part: stacks moved on, the batch's reviews followed to their end, colleagues kept posted.
export async function tick(): Promise<void> {
  await useSlots();
  await stacksTick(); // first: a stack's next PR is queued in this same pass
  await tidy();
  await declineQueued(); // before requeueLost, which would put a lost one back in line
  await requeueLost();
  await wakeHeld(); // a usage limit or sign-in that ended wakes the reviews it held, whatever their own look says
  markSlotWaits();
  await recordRefusals();
  await resumePublishing(); // before settle: a review handed over when the companion went away is posted again
  await settle();
  await keepSlots();
  await followEnded();
  await followReruns();
  await keepPosted();
}
