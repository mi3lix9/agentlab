// A call to an agent that gave up (every try failed, or the agent refused it for good): what it meant shows on its run,
// so nothing waits on it unseen; a retry from the hub puts it back as it was before.
import type { DispatchData } from '@/core/utils/docket-jobs.ts';

export type RunCall = Exclude<DispatchData, { call: 'runMention' }>;
