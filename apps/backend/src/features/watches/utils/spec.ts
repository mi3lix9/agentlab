// What a watch runs on, as Zod: the exploration's hand-over (watch.json): the PR's claims, each with how production
// shows it and the connectors a check reads for it, what else could break, and how the repository's production deploys
// show; a check's structured answer; and the agent's memory of what the owner approved before (the connectors a
// repository's checks read, a release tool's exact call), so a later watch asks only about something new.
import { CHECK_VERDICTS, CLAIM_KINDS, Evidence, MAX_HOURS } from '@agentlab/core/watch';
import { z } from 'zod';

export const MAX_CLAIMS = 6;
export const MAX_WATCH_FOR = 6;
export const MAX_READS = 4; // connectors one claim's check reads
export const MAX_ISSUES = 20; // issues one triage looks at; the rest wait for the next wake

// Where a value is in a parsed answer: keys and list indexes, e.g. ["deployments", 0, "sha"].
export const Path = z
  .array(z.union([z.string().min(1), z.number().int().min(0)]))
  .min(1)
  .max(8);
export type Path = z.output<typeof Path>;

const Id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const Reads = z.array(z.string().min(1).max(40)).max(MAX_READS).default([]);

// What the PR says it does, from its title, description, linked issue and diff, as an outcome production can show, and
// how a check sees it there.
export const Claim = z.object({
  id: Id,
  kind: z.enum(CLAIM_KINDS),
  text: z.string().min(1).max(200), // "speeds up the board query", "adds the gift-card balance check"
  how: z.string().max(800).default(''), // the dataset, query, dashboard or issue search that shows it, and what working is
  reads: Reads, // the connectors that check reads (read-only)
  cannot_observe: z.string().max(300).default(''), // nothing connected can show it: why, plainly
});
export type Claim = z.output<typeof Claim>;

// Something else this PR could break, which each check looks for: a new error on a path the diff touched.
export const WatchFor = z.object({
  title: z.string().min(1).max(120), // "new errors in checkout"
  how: z.string().min(1).max(800),
  reads: Reads,
});
export type WatchFor = z.output<typeof WatchFor>;

// How production deploys of a repository show: through the agent's GitHub sign-in, or a connected tool that lists them.
export const ReleaseSignal = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('github-deployment'), environment: z.string().min(1).default('production') }),
  z.object({ kind: z.literal('workflow'), workflow: z.string().min(1), branch: z.string().min(1).default('main') }),
  // prefix: the tags of one app's releases, in a repository that ships several
  z.object({ kind: z.literal('github-release'), prefix: z.string().default('') }),
  z.object({ kind: z.literal('tag'), prefix: z.string().default('') }),
  z.object({
    kind: z.literal('mcp'),
    server: z.string().min(1),
    tool: z.string().min(1),
    args: z.record(z.string(), z.unknown()).default({}),
    rows: Path, // the list of deploys, newest first
    sha: Path, // in each: the commit it deployed
    at: Path, // in each: when it finished (ISO or epoch)
  }),
]);
export type ReleaseSignal = z.output<typeof ReleaseSignal>;

// How one source names production: the field its events carry and the value that means production. A source can have
// several (netzero's GitHub environments 1-api-prod and 1-treemap-prod); an empty value says the source doesn't tag it.
export const ProductionTag = z.object({
  source: z.string().min(1).max(40), // a connector's name, or "github" for deploy environments
  field: z.string().max(80).default(''), // "environment" (Sentry), "deployment.environment" (an Axiom field)
  value: z.string().max(80).default(''), // "production", "1-api-prod"
  release: z.string().max(200).default(''), // how its release or version shows: "tags like v1.2.3", "the release field"
});
export type ProductionTag = z.output<typeof ProductionTag>;
export const MAX_TAGS = 12;

// How a watch knows its PR is live: the signal that worked last for this repository (a cache: it approves nothing; a
// tool it calls is trusted as any other, store.ts approvedTool), and how its sources name production.
export const RepoConfig = z.object({
  release: ReleaseSignal,
  hours: z.number().min(1).max(MAX_HOURS).default(4),
  learned: z.string().max(4000).default(''),
  production: z.array(ProductionTag).max(MAX_TAGS).default([]),
});
export type RepoConfig = z.output<typeof RepoConfig>;

// watch.json, the exploration chat's hand-over.
export const Handover = z.object({
  claims: z.array(Claim).max(MAX_CLAIMS).default([]),
  watch_for: z.array(WatchFor).max(MAX_WATCH_FOR).default([]),
  no_signal: z.array(z.string().max(300)).max(20).default([]), // parts of the diff with no log or error signal
  learned: z.string().max(4000).default(''),
  production: z.array(ProductionTag).max(MAX_TAGS).default([]), // how each source the checks read names production
  release: ReleaseSignal.optional(), // how this PR's production deploys show, where the repository's known signal is not it
  cannot_see: z.string().max(500).default(''), // nothing connected can see production: what it looked at
});
export type Handover = z.output<typeof Handover>;

// Each connector's read tools by name: the ones a check may call (mcp-pool.ts readTools).
export const ReadTools = z.record(z.string(), z.array(z.string()));
export type ReadTools = z.infer<typeof ReadTools>;

// What a watch's checks read and look for, kept on the watch from its hand-over.
export const Plan = z.object({
  reads: z.array(z.string()), // every connector its checks read, sorted
  watchFor: z.array(WatchFor),
  tools: ReadTools.optional(), // their read tools as validation listed them; absent before then
  production: z.array(ProductionTag).optional(), // how its sources name production; absent on a plan from before
});
export type Plan = z.infer<typeof Plan>;

// What a check saw its events in, so code can drop what isn't production (production.ts).
const Where = {
  source: z.string().max(40).default(''), // the connector it read, as named in the message
  environment: z.string().max(80).default(''), // the environment value the events carry, as the source shows it; '' none
};

// One check's answer (T3 hands it back as the turn's output, validated against this schema): each claim judged, what
// new broke, and a connector it couldn't reach.
export const CheckOut = z.object({
  filter: z.string().max(300).default(''), // how it kept to production: the environments and releases it counted
  claims: z
    .array(
      z.object({
        id: z.string().max(40),
        verdict: z.enum(CHECK_VERDICTS),
        why: z.string().max(500),
        // with unclear only: one line why no data source can ever show it (the claim is then set aside)
        unconfirmable: z.string().max(300).default(''),
        evidence: z.array(Evidence).max(5).default([]),
        ...Where,
      }),
    )
    .max(MAX_CLAIMS),
  broke: z
    .array(
      z.object({
        title: z.string().min(1).max(120),
        why: z.string().max(500),
        evidence: z.array(Evidence).max(5).default([]),
        ...Where,
        severe: z.boolean().default(false), // many users hit it now: told at once
      }),
    )
    .max(5)
    .default([]),
  blocked: z
    .array(z.object({ server: z.string().max(40), reason: z.enum(['not_connected', 'signin']) }))
    .max(MAX_READS * MAX_CLAIMS)
    .default([]),
});
export type CheckOut = z.output<typeof CheckOut>;

// A watch's name in a shared check: its repository and PR, which the answer's parts are told by.
export const refOf = (w: { repo: string; number: number }) => `${w.repo}#${w.number}`;

// A shared check turn's answer (decision 22): one part for each watch the turn covered, the same shape as a lone
// watch's answer, named by `watch`.
export const BatchOut = z.object({
  watches: z.array(CheckOut.extend({ watch: z.string().max(120) })),
});
export type BatchOut = z.output<typeof BatchOut>;

// The parts of a turn's answer by watch ref; a watch the answer left out has none. A turn asked before checks were
// shared answers for its one watch in the old shape, which is that watch's part.
export function partsOf(answer: unknown, refs: string[]): Map<string, CheckOut> {
  const parts = new Map<string, CheckOut>();
  const batch = BatchOut.safeParse(answer);
  if (batch.success) {
    for (const { watch, ...part } of batch.data.watches)
      if (refs.includes(watch) && !parts.has(watch)) parts.set(watch, part);
    return parts;
  }
  const lone = CheckOut.safeParse(answer);
  const only = refs[0];
  if (lone.success && refs.length === 1 && only) parts.set(only, lone.data);
  return parts;
}

// investigate.json: why a claim was not confirmed, and a follow-up when there's a clear one.
export const Investigation = z.object({
  summary: z.string().min(1).max(2000),
  follow_up: z.string().max(500).default(''),
});

// triage.json, a wake's hand-over: one verdict for each issue it was given, by the ref the prompt names it with.
export const Triage = z.object({
  issues: z
    .array(
      z.object({
        ref: z.string().min(1).max(200),
        verdict: z.enum(['ours', 'not_ours', 'noise']),
        summary: z.string().min(1).max(2000), // what broke and why, in two or three sentences
      }),
    )
    .min(1)
    .max(MAX_ISSUES),
});
export type Triage = z.output<typeof Triage>;

// fix.json, the fix's hand-over: the draft PR it opened, or the number of an open PR in the watched repository that
// already fixes the issue (`adopt`).
export const FixHandover = z.union([
  z.object({
    pr: z.object({
      repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
      number: z.number().int().positive(),
      url: z.string(),
    }),
  }),
  z.object({ adopt: z.number().int().positive() }),
]);

// adopt-review.json: the chat's read-only review of a colleague's PR it adopted, with nothing posted on the PR.
export const AdoptReview = z.object({
  verdict: z.enum(['approve', 'changes']),
  findings: z.string().min(1).max(4000), // what it checked, and for `changes` what must change
});

// A call the release signal makes that the owner approves: a tool not marked read-only, with its exact arguments.
export const Ask = z.object({
  server: z.string(),
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
});
export type Ask = z.infer<typeof Ask>;

// The same JSON whatever order its keys came in.
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return v === undefined ? 'null' : JSON.stringify(v);
}

// An approval's key: the repository, the tool and its exact arguments, so approving one call approves no other.
export function askKey(repo: string, a: Ask): string {
  const hash = new Bun.CryptoHasher('sha256').update(canonical(a.args)).digest('hex').slice(0, 16);
  return `${repo} ${a.server}/${a.tool} ${hash}`;
}

// One watch's plan as an Allow shows it.
export const PlanShown = z.object({
  repo: z.string(),
  reads: z.array(z.string()),
  asks: z.array(Ask),
  tools: ReadTools.optional(),
});
export type PlanShown = z.infer<typeof PlanShown>;

// What an Allow showed, as kept with the rows it approved.
export const Shown = z.object({
  reads: z.array(z.string()),
  asks: z.array(Ask),
  tools: ReadTools.optional(), // absent on an Allow signed before the tools were listed: it allows no read
  // the plans of every PR a batch's one Allow showed together (this one among them); absent for a watch started alone
  batch: z.array(PlanShown).optional(),
});
export type Shown = z.infer<typeof Shown>;

// What an Allow was shown: a hash of the repository, the connectors its checks read with the read tools of each, and
// every exact call it asks for, whatever their order. Without tools it is the hash of an Allow from before they were listed.
export function planSeen(repo: string, reads: string[], asks: Ask[], tools?: ReadTools): string {
  const calls = asks.map((a) => canonical({ server: a.server, tool: a.tool, args: a.args })).sort();
  const listed =
    tools && Object.fromEntries(Object.entries(tools).map(([server, names]) => [server, [...names].sort()]));
  const what = canonical({ repo, reads: [...reads].sort(), calls, ...(listed && { tools: listed }) });
  return new Bun.CryptoHasher('sha256').update(what).digest('hex').slice(0, 32);
}

// What a batch's one Allow was shown: the plans of all its PRs, whatever their order, each as `planSeen` hashes it.
export function batchSeen(plans: PlanShown[]): string {
  const seen = plans.map((p) => planSeen(p.repo, p.reads, p.asks, p.tools)).sort();
  return new Bun.CryptoHasher('sha256')
    .update(canonical({ batch: seen }))
    .digest('hex')
    .slice(0, 32);
}

// The check turn's answer as T3 asks the chat for it (--output-schema).
export function checkSchema(): Record<string, unknown> {
  return z.toJSONSchema(BatchOut, { io: 'input' }) as Record<string, unknown>;
}
