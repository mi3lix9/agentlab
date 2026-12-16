// A run's issue as it is used: read from Docket by its id where the run needs its content (the repository it picks, the
// plan chat's start, the review chat's start), never kept in the run. A dispatch from before (an agent or a Docket
// that keeps the content in it) still works: what it holds answers when Docket gives none.
import { IssueBrief } from '@agentlab/core/docket-link';
import { Effect } from 'effect';
import { IssueGone, type LinkDown } from '@/features/runs/errors.ts';
import { RunsRepository } from '@/features/runs/repository.ts';
import type { Brief, Dispatch } from './pipeline.ts';
import { Link } from './services.ts';

// Docket's answer, else what the dispatch holds of the issue. Docket not reached with nothing held fails with LinkDown
// (the caller tries again: a run waits for Docket, it is never failed or dropped for it); Docket having none to give
// with nothing held fails with IssueGone. Docket's answer is also what lets the dispatch let go of its copy.
export function issueOf(
  runId: string,
  dispatch: Dispatch,
): Effect.Effect<Brief, LinkDown | IssueGone, Link | RunsRepository> {
  return Effect.gen(function* issueOf() {
    const held = IssueBrief.safeParse(dispatch.issue);
    const id = dispatch.issue.id;
    if (id) {
      const link = yield* Link;
      const fresh = yield* link
        .issue(id)
        .pipe(Effect.catchTag('LinkDown', (e) => (held.success ? Effect.succeed(undefined) : Effect.fail(e))));
      if (fresh) {
        yield* (yield* RunsRepository).trimIssue(runId);
        return fresh;
      }
    }
    if (held.success) return held.data;
    return yield* IssueGone.of(runId);
  });
}
