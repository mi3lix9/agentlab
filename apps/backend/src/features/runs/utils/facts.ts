// What a Docket run keeps of its own besides its machine (runs.db's runs.facts): the shape of the facts, and the shape a row
// of them can have (a run saved before a fact existed lacks it; pipeline.ts factsFrom puts it back).
import { Plan } from '@agentlab/platform/review/triage';
import { z } from 'zod';
import { SavedTurn } from '@/features/runs/turn.machine.ts';
import { Finding, Part } from './handoff.ts';

const Pr = z.object({ repo: z.string(), number: z.number(), url: z.string() });

export const Facts = z.looseObject({
  project: z.string(), // the workspace folder of the board's repository, or the one the agent picked
  picked: z.string(), // why the agent picked it ('' : the settings named it, or it is the only one)
  approved: z.boolean(), // the plan in its plan chat is OK'd (by the owner, or the board needs none)
  resumed: z.boolean(), // this attempt went back to an earlier run's chat
  reviewBy: z.enum(['', 'agent', 'companion']),
  reviewPlan: Plan.nullable(), // the ladder's sizing of the PR for the agent's own review chat (null: not sized)
  pr: Pr.nullable(),
  branch: z.string(),
  plan: z.array(z.string()),
  parts: z.array(Part), // a plan split into PRs: part 1 is this run's, the others become sub-issues on the OK
  subIssues: z.array(z.string()), // the later parts' issues, once Docket made them
  handed: z.enum(['', 'complete']), // the work was handed over whole (its plan steps done or moved), so a Resume reviews again
  moved: z.array(z.object({ step: z.number(), issue: z.string(), why: z.string() })), // plan steps the work moved to new issues
  risk: z.enum(['low', 'normal', 'high']),
  reasons: z.array(z.string()),
  touches: z.array(z.string()),
  // url: the companion's review on GitHub, where its findings are; head: the commit it reviewed, the one a merge pins
  // open: how many findings it leaves open, blocking or not (findings holds those the agent's own review chat wrote out)
  review: z.object({
    summary: z.string(),
    findings: z.array(Finding),
    url: z.string(),
    head: z.string(),
    open: z.number(),
  }),
  ci: z.enum(['', 'passing', 'failing', 'running']),
  failing: z.array(z.object({ name: z.string(), url: z.string() })), // the checks that failed when the fix round began
  holding: z.enum(['', 'ci']), // an approved review with nothing open whose merge ask waits for CI to finish
  ciLooks: z.number(), // looks at the CI a held verdict waits for
  note: z.string(),
  ended: z.string(), // what stopped or failed it, as its card says while its chats halt
  reports: z.number(), // how many reports it has made: the next one's seq
  owed: z.number(), // how many effects it has owed, for their keys
  turns: z.record(z.string(), SavedTurn), // its chats' turns, as it follows them
  read: z.record(z.string(), z.string()), // per chat, the newest settled run whose hand-over was read (or found missing)
  activeMs: z.number(), // when it last entered a chat stage or was nudged (epoch ms): its stall watch counts from then
  heldMs: z.number(), // when it was last stuck (epoch ms)
  wait: z.string(), // the wait last told to Docket: a queued run's, or a usage limit holding a chat stage ('' : none)
  limitHeldMs: z.number(), // ms a usage limit held the companion's review: they do not count toward companionWaitMs
  limitLookedMs: z.number(), // the last look at the limit while the companion reviews (epoch ms)
  haltReadMs: z.number(), // a halting run's next read of T3 (epoch ms)
  mergeLooks: z.number(), // looks at a merge's running CI
  autoTried: z.boolean(), // the low_risk rule was checked for this approval
});
export type Facts = z.infer<typeof Facts>;

// A row of facts: every fact optional (and the review's own), and `seq`, the step counter a run from before the outbox kept.
export const StoredFacts = Facts.partial().extend({
  review: Facts.shape.review.partial().nullable().optional(), // a run saved long ago holds null
  seq: z.number().optional(),
});
export type StoredFacts = z.infer<typeof StoredFacts>;
