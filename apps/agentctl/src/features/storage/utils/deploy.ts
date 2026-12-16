// What the storage services ask of the stacks' deploy service.
import type { StacksDeploy } from '@/features/stacks/index.ts';

export type Deploy = Pick<StacksDeploy, 'agentBusy' | 'stackContainers' | 'start' | 'stop'>;
