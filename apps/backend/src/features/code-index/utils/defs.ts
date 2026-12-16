// The code index's jobs, on a queue of their own: its worker takes one job at a time, so one repository is indexed at once.
import { z } from 'zod';
import { defineJob } from '@agentlab/platform/queue';

export const CODE_INDEX = 'code-index';

const INDEX_WHY = { first: 'Index', changed: 'Update the index of', nightly: 'Update the index of' } as const;

// One repository's code index, built the first time and updated after that. It never fails (its repository keeps what
// went wrong, and the index loop decides when to try again), and one that does anyway is not kept to show as failed.
export const codeIndex = defineJob({
  queue: CODE_INDEX,
  name: 'code-index',
  schema: z.object({ repo: z.string().min(1), why: z.enum(['first', 'changed', 'nightly']) }),
  title: (d) => `${INDEX_WHY[d.why]} ${d.repo.split('/').at(-1) ?? d.repo} for code search`,
  options: { attempts: 1, removeOnComplete: { age: 86400 }, removeOnFail: true },
});

// Each night: a code-index job for every T3 project repository that changed since it was last indexed.
export const codeIndexNightly = defineJob({
  queue: CODE_INDEX,
  name: 'code-index-nightly',
  schema: z.object({}),
  title: () => 'Bring the code indexes up to date',
  options: { removeOnComplete: { age: 86400 }, removeOnFail: true },
});
