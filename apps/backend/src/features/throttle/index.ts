// The heavy-job throttle: agents' installs, builds and test runs wait for room before they start. The host's broker
// (service.ts) admits them and learns each one's peak memory (peaks.json); the agent's end (run.service.ts) is the
// command `agent-throttle-run` the shims send them to. Both ends speak the spool handshake of utils/spool.ts.
import { Layer } from 'effect';
import { ThrottleBrokerService } from './broker.service.ts';
import { ThrottleFactsService } from './facts.service.ts';
import { ThrottlePeaksService } from './peaks.service.ts';
import { ThrottleService } from './service.ts';
import { ThrottleSpoolService } from './spool.service.ts';

// The host's side: the broker over its peaks, its facts and the agents' spools (it needs the host's HostContext).
export const ThrottleLayer = Layer.mergeAll(
  ThrottleService.layer,
  ThrottleBrokerService.layer.pipe(
    Layer.provide(Layer.mergeAll(ThrottlePeaksService.layer, ThrottleFactsService.layer, ThrottleSpoolService.layer)),
  ),
);

export { ThrottleBrokerService } from './broker.service.ts';
export { ThrottleFactsService } from './facts.service.ts';
export { ThrottlePeaksService } from './peaks.service.ts';
export { ThrottleProcService } from './proc.service.ts';
export { ThrottleRunService, type Outcome } from './run.service.ts';
export { ThrottleService } from './service.ts';
export { ThrottleSpoolService } from './spool.service.ts';
export { exitAs } from './utils/throttle-run.ts';
