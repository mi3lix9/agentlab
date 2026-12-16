// The keepalive feature: an opt-in ping per signed-in provider so its rolling usage window is always running. The
// switch is the agent's `usage_keepalive` setting; each provider's ping is a job on the agent's queue.
import { Layer } from 'effect';
import { KeepaliveController } from './controller.ts';
import { KeepaliveDepsService } from './deps.service.ts';
import { KeepaliveJobs } from './jobs.ts';
import { KeepaliveService } from './service.ts';

// What the agent gives it: its context, its queue, the runner and the sign-ins' and chats' services (T3's providers, the
// account pool's usage data, the model call); the rest is the feature's.
export const KeepaliveLayer = Layer.mergeAll(
  KeepaliveService.layer,
  KeepaliveJobs.layer,
  KeepaliveController.layer,
  KeepaliveDepsService.layer,
);

export { KeepaliveController, KeepaliveDepsService, KeepaliveJobs, KeepaliveService };
export { PingData, usagePing } from './utils/ping-job.ts';
export { isOn, jobId, reconcile, SETTING, step, turn, view, type Deps, type Provider } from './utils/keepalive.ts';
export {
  AFTER_RESET_MS,
  AHEAD_MARGIN_MS,
  backoffMs,
  BACKOFF_MAX_MS,
  BACKOFF_MS,
  farAheadMs,
  nextPing,
  PING_PROMPT,
  resetOf,
  rollingOf,
  ROLLING,
  SIGNED_OUT_LOOK_MS,
} from './utils/plan.ts';
