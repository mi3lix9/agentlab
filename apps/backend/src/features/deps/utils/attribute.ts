// Whose failure a red test run on an upgrade was, from its red tests run again on the candidate and on the base alone
// (the same release, the same overlay). Only a test red on the candidate again while the base is not red holds the
// upgrade back; red on the base too fails on this machine without the upgrade, green on the rerun is a flake. Either
// is still recorded as a bug to fix.
import { redJobs, type Failure, type Flake, type Verdict } from '@/features/deps/machine.ts';

export function attribute(first: Failure, rerun: Failure, control: Failure): Verdict {
  const upgrade: string[] = [];
  const unchecked: string[] = []; // red twice, with no run on the base to compare (it could not be installed)
  const flakes: Flake[] = [];
  const baseRed: string[] = [];
  const ok = (run: Failure, job: string): boolean | undefined => run.jobs.find((j) => j.name === job)?.ok;
  for (const job of redJobs(first.jobs)) {
    if (ok(control, job) === false) {
      flakes.push({ job, kind: 'base', log: control.log });
      baseRed.push(job);
    } else if (ok(rerun, job) === true) {
      flakes.push({ job, kind: 'flaky', log: first.log });
    } else {
      upgrade.push(job);
      if (ok(control, job) === undefined) unchecked.push(job);
    }
  }
  const passed = upgrade.filter((j) => !unchecked.includes(j));
  const log = upgrade.length
    ? [
        ...(passed.length ? [`${passed.join(', ')} failed with the upgrade twice and passed without it.`] : []),
        ...(unchecked.length
          ? [
              `${unchecked.join(', ')} failed with the upgrade twice; without it they could not be run (${control.log}).`,
            ]
          : []),
        rerun.log || first.log,
      ].join('\n')
    : '';
  return { upgrade, log, flakes, baseRed };
}
