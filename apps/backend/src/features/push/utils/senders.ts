// What the push queue's jobs do: one web push, one Bark push, and one push now.
import type { Job } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import type { z } from 'zod';
import type { Ping } from './types.ts';
import { refused } from './bark.ts';
import type { PushSenders, webPushJob } from '@/features/push/jobs.ts';

// One web push: a subscription the push service calls gone (404, 410) is removed and the job ends there.
export async function sendWebPush(s: PushSenders, d: z.output<typeof webPushJob.schema>): Promise<string> {
  const sub = s.push.subscriptions(d.person).find((x) => x.endpoint === d.endpoint);
  if (!sub) return 'the device unsubscribed';
  const status = await s.webpush.send(sub, d.message, d.case, s.fetch);
  if (status === 404 || status === 410) {
    s.push.unsubscribe(d.person, d.endpoint);
    throw new UnrecoverableError(`the push service says this device is gone (${status}); it was removed`);
  }
  if (status < 200 || status >= 300)
    throw new Error(status ? `the push service answered ${status}` : 'the push service is unreachable');
  return 'sent';
}

// One Bark push: the person's history gets it once it went, or once it ran out of tries. Bark saying no (4xx) ends it
// at once; a phone marked for re-registration is skipped until a test push or a new key clears the mark.
export async function sendBark(s: PushSenders, p: Ping, job: Pick<Job, 'attemptsMade' | 'opts'>): Promise<string> {
  const settings = s.push.settings(p.person);
  const why = s.bark.unsendable(settings);
  if (why) throw new UnrecoverableError(why);
  if (settings.reregister) return 'skipped: Bark on this iPhone has no push token';
  const result = await s.bark.post(s.bark.payload(p, settings));
  const last = refused(result) || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
  if (result[0] || last) s.push.record(p, result);
  s.push.note(p.person, result);
  if (!result[0]) {
    const reason = result[1] || 'Bark refused it';
    throw refused(result) ? new UnrecoverableError(reason) : new Error(reason);
  }
  return 'sent';
}

// One push now, logged: what the Notifications page's Test button and the iPhone link do (the person waits). It tries
// even while the phone is marked for re-registration, so the person can check their fix.
export async function sendNow(s: Pick<PushSenders, 'push' | 'bark'>, p: Ping): Promise<[boolean, string, number?]> {
  const settings = s.push.settings(p.person);
  const why = s.bark.unsendable(settings);
  if (why) return [false, why];
  const result = await s.bark.post(s.bark.payload(p, settings));
  s.push.record(p, result);
  s.push.note(p.person, result);
  return result;
}
