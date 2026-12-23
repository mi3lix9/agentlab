# host

What runs on the server itself, outside containers: the watcher (the hub's hands, the host queue's workers and
schedules), the throttle broker and the boot-time mounts. Runs as root under systemd, on Bun, from the current release
(`/opt/agentlab/releases/current`); the units, install steps and the host's Valkey build are in
[`host/`](../../../host/README.md).

One program, several units (`bun apps/backend/src/entry/host.ts <command>`):

| Command                   | What                                                                                                                                                                                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `watch`                   | the sensing loops (storage, secrets, containers every 30 s; agents' request folders every second), the host queue's workers, the schedules, and the host API for the hub on `<data>/hub/host.sock` |
| `throttle`                | the heavy-job admission broker (a live service, not queued: it answers a waiting shim in milliseconds)                                                                                             |
| `scan`                    | the per-folder storage breakdown, run by the watcher in a unit of its own                                                                                                                          |
| `janitor --dry`           | what a cleanup would remove, for a person at the terminal (and the hub's preview job); `--why <reason>` names the run in its record                                                                |
| `janitor`, `deps-upgrade` | a chore's work, in a process its job starts (`nice -n 10 ionice -c 3`): its walks and copies are synchronous and would stall the watcher; it ends with a `result: <json>` line                     |

Uses: `@agentlab/platform`: `cluster`, `requests` (it owns the throttle spool format there, `spool.ts`), `files` (it
owns `safe.ts` there: `O_NOFOLLOW` per component through `/proc/self/fd`), `queue`, `log`; `@agentlab/core` (it owns
`host.ts`).

## The host queue

Valkey at `/run/agentlab/queue.sock` (`AGENTLAB_QUEUE`; `agentlab-queue.service`, root only, append-only data in
`<data>/queues/host`), four queues for four kinds of concurrency:

| Queue           | Concurrency | Jobs                                                                                                                                                                              |
| --------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host`          | 1           | `manage` (the hub's Manage screens), `convert` (a disk to btrfs, progress from agentctl's state file), `update` (`agentctl update --scheduled`), `backup` (`agentctl backup run`) |
| `host-requests` | 2           | `request` (an agent's companion request: create, remove, connect, disconnect, restart, stop, start)                                                                               |
| `host-chores`   | 2           | `janitor`, `janitor-preview` (the same, dry), `deps-upgrade`, each in a process of its own                                                                                        |
| `host-network`  | 1           | `join-networks` (core services back on every agent's network, an agent taken off a network Coolify added): never behind a long chore, so it is fixed within a 30 s round          |

Every job that runs agentctl does so in a transient unit (`systemd-run --unit agentlab-job-<job id>-<try>`), its output
in `<data>/hub/watch/jobs/<job id>.log` and its exit code in a file beside it. The unit gets `AGENTLAB_CONFIG` and
`AGENTLAB_CLUSTER` from the watcher (a transient unit inherits none); `update` and `backup` run at `Nice=10` and idle IO,
and a backup stops after 3 h (a stuck one would hold agentctl's lock). The job keeps the run in its data while it
lasts, so a job picked up again after its worker died (a watcher restart, an update of the host app, a crash) follows
the same unit instead of starting a second run. agentctl saying no fails the job at once with agentctl's words; a run
that never started or was lost is tried again. A secret never enters a job: the watcher writes it at intake.

Schedules (job schedulers in the cluster's time zone; `apply` removes the systemd timers they replaced): `janitor`
twice a day (and at once when a disk passes 90 %), `backup` at `backups.time`,
`update` at `updates.time` when `updates.agentlab` is `daily`, `deps-upgrade` daily unless `updates.deps` is `off`. With `updates.signers_file` set, `update` takes only a commit with an
SSH signature by a key in that file (GPG signatures, GitHub's merge signature included, are refused). The hub lists them, runs one now,
and retries or dismisses failed jobs through the jobs API on the same socket.

`deps-upgrade` (`src/features/deps/`): every pinned npm package, Bun and the third-party pins in `versions.json` (the stacks'
images by their project's GitHub releases, each new tag checked in its registry; the agent image's Node base, git, ttyd
pctx and rtk-oss) moved to the newest version published at least 7 days ago (Drizzle on its rc/beta line;
`@agentlab/platform/releases`; stable releases only, in the tag's variant), in a scratch copy of the deployed release with the
accepted overlay, and tested on this machine: when packages or Bun moved, the install (with network, a scope in
`agentlab.slice` capped at 3 GB without swap, 30 min) and `bun run typecheck` in a sandboxed unit (no network, root as
in CI, since the tests chown and write root-only files, but in a `/` of its own holding only the read-only system, the
scratch copy, Bun and Valkey, with only `CAP_CHOWN`, `CAP_FOWNER`, `CAP_DAC_OVERRIDE`, `CAP_SETUID` and `CAP_SETGID`, a
system call filter, the same cap, 15 min); then the tests the change can affect (the copy's own
`scripts/ci/affected.ts --deps-dirs`), one app or package per sandboxed unit (the same cap, 15 min each; a Valkey of its
own for the queue tests, and the run's Bun package cache, filled by the installs and gone when the run ends, for the
tests that install packages offline). The end of a failed check's output goes to the job's log, 20 lines each. A red test runs again on the set and on the base alone before it holds anything back
(`src/features/deps/utils/attribute.ts`); red on the base too, or green again, is recorded as a flake and the set is taken. Nothing
needs GitHub: every machine keeps itself current, and Dependabot keeps the repo current. What passes becomes
`<data>/state/deps/overlay/` (the one before kept as `overlay.prev`) for the next `agentctl update` to deploy (rolling
back what breaks a service); when the whole set fails, each upgrade is tried alone on the passing set (at most 4 a run;
the rest wait for the next run) and the ones that fail are held in `held.json` with the check (`install`, `typecheck`,
`download` or `test`) and its lines, tried again once the release moves on, a newer version appears or the checks
change (`CHECKS`). The run is an XState machine (`src/features/deps/machine.ts`: finding → checking → accepting → done, with
bisecting and failed) saved in `run.json` after every move, so a restart carries on. A new Bun is downloaded from its GitHub release, the checksum list's
signature checked with `cli/bun-release-key.asc` from the release. `status.json` is what `agentctl status` reports;
`held.json` and agentctl's `rolled-back.json` (updates that broke a service once deployed) are what the host API's
`held` call gives the hub.

## Files

| File                                   | What                                                                                                                                |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `src/entry/host.ts`                    | the commands above; `watch` migrates, starts workers, the API and the loops; composes the Effect services each process runs on      |
| `src/core/`                            | paths and intervals (`utils/host-settings.ts`), what every part works with (`host-context.ts`), the API's socket (`host-api.ts`)    |
| `src/features/*/applier.controller.ts` | each feature's routes of `contracts/host.ts` (the unix socket is 0660, the hub's group), mounted by the entry; the loops are jobs's |
| `src/features/events/`                 | the one writer of the activity log (`events.jsonl`); agentctl posts its lines through the API                                       |
| `src/features/jobs/`                   | job definitions, adding them, the agentctl units, each job's worker, the schedules                                                  |
| `src/features/storage/`                | usage, conversions, the scan, btrfs stored sizes                                                                                    |
| `src/features/alerts/`                 | the alert machine and its state                                                                                                     |
| `src/features/{stacks,secrets}/`       | inventory, containers and network fixes; secrets                                                                                    |
| `src/features/{channels,companions}/`  | reads for the channels service; agents' requests                                                                                    |
| `src/features/cleanup/`                | the cleanup (its record in `cleanup.json`), orphaned processes in agents, agentlab's leftovers on the host, the package-file dedupe |
| `src/features/throttle/`               | the broker, its scheduler, learned peaks, live facts, the spool                                                                     |
| `src/features/deps/`                   | the dependency upgrade and where versions come from                                                                                 |
| `src/migrate.ts`                       | the first start after the Python watcher                                                                                            |

## Upgrading from the Python watcher

`src/migrate.ts` runs once on the first start of `watch` (each step recorded in `<data>/hub/watch/.migrations.json`,
what it takes backed up in `<data>/hub/watch/.pre-ts/<step>/`, 0700; an input removed only once its job is in the
queue):

- `jobs/<id>.json` still `running` → a `manage` job that re-attaches to its unit `agentlab-job-<id>` and reads its log
  (linked as `manage-<id>.log`). It goes first, so nothing queued behind it starts agentctl beside it.
- `jobs/queue/*.json` (the hub's queued Manage jobs) → `manage` jobs, oldest first, job id `manage-<old id>`; a
  `storage.convert` → a `convert` job; one that doesn't fit the contract still becomes a job, which fails with why.
- Finished jobs (`jobs/<id>.json` done or failed) are not carried: their outcome is already on the activity feed
  (`events.jsonl`, kept), and their logs stay in `jobs/`.
- `requests/<action>~<target>` (the hub's buttons pressed just before the update) → carried out as the API would.
- Agents' `~/.agentlab/requests/<action>~companion~<name>` → a secret or settings answered at once, the rest `request`
  jobs; each answered in the old form (`~/.agentlab/results/<old name>.json`), where the old `companion` command waits.
  A secret's value is never in a backup, an answer or a log. An agent still on the Python image keeps writing that form
  until its own update (which waits for it to be idle), so the watcher's intake answers it the same way after the first
  start too (`takeOld` in `src/features/companions/utils/requests.ts`); it goes with the Python image.

Unchanged and read as they are: `state.json`, `usage.json`, `containers.json`, `events.jsonl`, the throttle's
`peaks.json`, agentctl's `<data>/state/*`. Tested on files in the Python formats
(`tests/backend/support/host/fixtures/python/`).

## Tests

In `tests/backend/<feature>/`: on CI, or one feature or file at a time on a host
(`TESTS=tests/backend/deps scripts/check.sh tests`, capped). `app/integration/queue.test.ts` needs a Valkey
(`AGENTLAB_TEST_QUEUE`, as `scripts/check.sh tests` sets); `setup/unit/install.test.ts` runs the repo's `host/install`
steps; `migrate/unit/migrate.test.ts` starts on files in the Python watcher's formats
(`tests/backend/support/host/fixtures/python/`), twice.
