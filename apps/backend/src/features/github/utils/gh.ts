// Pull requests through the agent's own gh sign-in: every `gh pr` call and how its answer reads, for Docket's runs and
// the watches alike. A merge always pins the reviewed head, so a push that lands after the review is never merged.
import type { PrRef } from '@agentlab/core/pull-rules';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { Effect } from 'effect';

export type Checks = '' | 'running' | 'passing' | 'failing';

const pr = (p: PrRef): string[] => [String(p.number), '-R', p.repo];

export const pulls = {
  view: (p: PrRef, fields: readonly string[]): string[] => ['pr', 'view', ...pr(p), '--json', fields.join(',')],
  // out of draft: its review starts
  ready: (p: PrRef): string[] => ['pr', 'ready', ...pr(p)],
  // squashed, and only while `head` is its head commit: never a commit nobody checked
  merge: (p: PrRef, head: string): string[] => ['pr', 'merge', ...pr(p), '--squash', '--match-head-commit', head],
  diff: (p: PrRef): string[] => ['pr', 'diff', ...pr(p)],
};

export const records = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : []);

// `gh pr view --json` output as an object; undefined when it is not one.
export function viewed(out: string): Record<string, unknown> | undefined {
  let data: unknown;
  try {
    data = JSON.parse(out);
  } catch {
    return undefined;
  }
  return isRecord(data) ? data : undefined;
}

export interface PullState {
  state: string; // OPEN | MERGED | CLOSED
  ci: Checks;
  files: string[];
  draft: boolean;
  head: string; // its head commit
  failing: FailedCheck[]; // the checks that failed
}

export interface FailedCheck {
  name: string;
  url: string; // its run's page, where its log is
}

const PULL_FIELDS = ['state', 'statusCheckRollup', 'files', 'isDraft', 'headRefOid'];

// A pull request's state through `gh pr view`; undefined: gh refused it, or its answer is not one.
export function pullState<E>(
  gh: (argv: string[]) => Effect.Effect<{ code: number; out: string }, E>,
  pr: PrRef,
): Effect.Effect<PullState | undefined, E> {
  return gh(pulls.view(pr, PULL_FIELDS)).pipe(
    Effect.map((r) => {
      const data = r.code ? undefined : viewed(r.out);
      if (!data) return undefined;
      return {
        state: str(data['state']),
        ci: checksOf(data['statusCheckRollup']),
        files: records(data['files']).map((f) => str(f['path'])),
        draft: data['isDraft'] === true,
        head: str(data['headRefOid']),
        failing: failedChecks(data['statusCheckRollup']),
      };
    }),
  );
}

const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

// The failed checks of gh's statusCheckRollup: a check run has a name and detailsUrl, a status context a context and
// targetUrl.
export function failedChecks(rollup: unknown): FailedCheck[] {
  return records(rollup)
    .filter((c) => FAILED.has((str(c['conclusion']) || str(c['state']) || str(c['status'])).toUpperCase()))
    .map((c) => ({
      name: str(c['name']) || str(c['context']) || 'a check',
      url: str(c['detailsUrl']) || str(c['targetUrl']),
    }));
}

// gh's statusCheckRollup as one: any check failed, else any not passed yet (running, or a result it doesn't know), else
// passing; '' with no checks.
export function checksOf(rollup: unknown): Checks {
  const results = records(rollup).map((c) =>
    (str(c['conclusion']) || str(c['state']) || str(c['status'])).toUpperCase(),
  );
  if (!results.length) return '';
  if (results.some((r) => FAILED.has(r))) return 'failing';
  if (results.some((r) => !PASSED.has(r))) return 'running';
  return 'passing';
}
