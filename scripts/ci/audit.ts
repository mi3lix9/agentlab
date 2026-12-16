// CI's time, from its real runs: every job split into waiting (queued), setup (the runner, the checkout and
// .github/actions/setup) and running (the rest), at p50 and p95, and each run's wall time and runner minutes.
// Usage: bun scripts/ci/audit.ts [runs=150] [--branch=<name>] [--event=pull_request|push]   (needs gh, signed in)
import { execFileSync } from 'node:child_process';

interface Step {
  name: string;
  started_at: string | null;
  completed_at: string | null;
}
interface Job {
  name: string;
  conclusion: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  steps?: Step[];
}

const gh = (args: string[]): string => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
const seconds = (from: string | null, to: string | null) =>
  from && to ? (Date.parse(to) - Date.parse(from)) / 1000 : 0;

export function pct(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.round((p / 100) * (sorted.length - 1)))] ?? 0;
}

// A step that is the job's setup: the runner's own, the checkout and our setup action.
const SETUP = /^(Set up job|Run actions\/checkout|Run \.\/\.github\/actions\/setup)/;

export function split(job: Job): { wait: number; setup: number; run: number } {
  const total = seconds(job.started_at, job.completed_at);
  const setup = (job.steps ?? [])
    .filter((s) => SETUP.test(s.name))
    .reduce((sum, s) => sum + seconds(s.started_at, s.completed_at), 0);
  return { wait: seconds(job.created_at, job.started_at), setup, run: Math.max(0, total - setup) };
}

if (import.meta.main) {
  const count = Number(process.argv.find((a) => /^\d+$/.test(a)) ?? 150);
  const flag = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const repo = gh(['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner']).trim();
  const filters = [
    ...(flag('branch') ? ['-b', flag('branch') ?? ''] : []),
    ...(flag('event') ? ['-e', flag('event') ?? ''] : []),
  ];
  const runs = JSON.parse(
    gh(['run', 'list', '-R', repo, '-w', 'CI', '-L', String(count), ...filters, '--json', 'databaseId,conclusion']),
  ) as { databaseId: number; conclusion: string }[];
  const byJob = new Map<string, { wait: number[]; setup: number[]; run: number[] }>();
  const wall: number[] = [];
  const minutes: number[] = [];
  for (const r of runs) {
    const { jobs } = JSON.parse(gh(['api', `repos/${repo}/actions/runs/${r.databaseId}/jobs?per_page=100`])) as {
      jobs: Job[];
    };
    const ran = jobs.filter((j) => j.conclusion !== 'skipped' && j.started_at && j.completed_at);
    minutes.push(ran.reduce((sum, j) => sum + seconds(j.started_at, j.completed_at), 0) / 60);
    if (r.conclusion === 'success' && ran.length) {
      const first = Math.min(...ran.map((j) => Date.parse(j.created_at)));
      const last = Math.max(...ran.map((j) => Date.parse(j.completed_at ?? '')));
      wall.push((last - first) / 1000);
    }
    for (const j of ran.filter((x) => x.conclusion === 'success')) {
      const family = j.name.replace(/ \(.*\)$/, '');
      const row = byJob.get(family) ?? { wait: [], setup: [], run: [] };
      const s = split(j);
      row.wait.push(s.wait);
      row.setup.push(s.setup);
      row.run.push(s.run);
      byJob.set(family, row);
    }
  }
  const f = (n: number) => n.toFixed(0).padStart(6);
  console.log(`${runs.length} runs of CI${filters.length ? ` (${filters.join(' ')})` : ''}`);
  console.log(`${'job'.padEnd(16)}     n  wait50 wait95 setup50 setup95  run50  run95`);
  for (const [name, r] of [...byJob].toSorted((a, b) => pct(b[1].run, 50) - pct(a[1].run, 50)))
    console.log(
      `${name.padEnd(16)} ${String(r.run.length).padStart(5)} ${f(pct(r.wait, 50))} ${f(pct(r.wait, 95))}  ${f(pct(r.setup, 50))}  ${f(pct(r.setup, 95))} ${f(pct(r.run, 50))} ${f(pct(r.run, 95))}`,
    );
  console.log(`green runs' wall time: p50 ${f(pct(wall, 50))} s, p95 ${f(pct(wall, 95))} s (${wall.length} runs)`);
  console.log(`runner minutes a run: p50 ${pct(minutes, 50).toFixed(1)}, p95 ${pct(minutes, 95).toFixed(1)}`);
}
