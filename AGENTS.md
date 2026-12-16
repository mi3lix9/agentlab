# Working in agentlab

The web app has its own notes in `apps/web/AGENTS.md`. How to contribute, the checks and the commit style are in
`CONTRIBUTING.md`.

## Imports

- Import through an alias, never a path that climbs (`../`). In `apps/<app>/src`, `@/` is that app's `src/`:
  `@/features/watches/index.ts`, `@/core/database.ts`, `@/entry/hub.ts`; the same folder or below stays `./x`. Another
  feature is reached through its index (`@/features/<f>/index.ts`). In `tests/`, the root `package.json` `imports`:
  `#backend/src/...` (and `#agentctl`, `#local`), `#tests/...`, `#packages/...`, `#scripts/...`; the web tests use
  `@/` for the web app. `scripts/arch-check.ts` fails a `../` import (`relative-import`).

## Where things go

- A service takes what it needs as arguments (`Service.make(util, other)`); the app's Util, Lock and Config are never
  reached through a plain function or a module-level instance. A test builds the service over a fake Util
  (`tests/agentctl/support`) or runs `main(argv, { util, lock, services })`.
- `tests/support/guard.ts` fails a test file that runs a host program (systemctl, systemd-run, journalctl, docker, wsl,
  powershell.exe) or reads the real `/etc/agentlab/cluster.toml`: fake them.

## Checks

- `git push` runs the `pre-push` hook of `lefthook.yml`, which checks format, lint and types over what the push changes
  in a few seconds. `bun install` installs it (it points `core.hooksPath` at `scripts/hooks`); a checkout
  without `bun install` fails the push, saying so. Don't skip it with `--no-verify`.
- CI (`.github/workflows/ci.yml`) runs on a pull request only what its diff can reach (`scripts/ci/affected.ts`). The
  merge queue and main run everything.
- Every check has a time budget (`scripts/ci/budget.sh`); past it, CI shows a warning but doesn't fail. A warning is
  still work: when a check gets slow, make it fast again. Don't widen the budget or a timeout, add a retry, or skip a
  test.
- Never run a whole test suite on the homelab: run one app, package or test file at a time (`CONTRIBUTING.md`).

## Models for helpers

Your session's instructions (your CLAUDE.md or AGENTS.md, written for this agent) list the concrete model and efforts of
each tier on your provider. When Token efficiency mode is on there, run every delegate, subagent, child thread and
workflow step on the **standard** tier and triage (sorting, classifying, short checks, log and diff skims) on the
**quick** tier, at the efforts listed. A tier is a position among your provider's current models, so this holds for
Claude, Codex or any provider: ask T3 (`orchestrator_capabilities`) when you have no list. Use the **deep** tier, or
another model, for a helper only when the person you work for asks for it. Delegate what can be done alone and read back
as a result; keep your own conversation on the model they picked.

## Tests clean up after themselves

Test files share one process and run in random order:

- `bun test` runs in workers that keep one global across their files (`--parallel --no-isolate --randomize`).
- Vitest in `apps/web` runs with `isolate: false` and `sequence.shuffle`.

Whatever a file leaves behind reaches files that run after it. The harness puts back what it can after every file:

- **Workspace (`tests/support/guard.ts`):** puts back the environment, the working folder, spies (`mock.restore()`) and
  the clock (`setSystemTime()`). A queue or worker left open fails the file that opened it.
- **Web app (`tests/web/support/setup.ts`):** puts back mocks, stubbed globals and env, timers, `localStorage`,
  `sessionStorage`, the document body and title, and the URL.

The rest is each test file's job:

1. Close what you open, in `afterEach` or `afterAll`: servers (`server.stop()`), databases (`db.close()`), queues and
   workers (`close()`), child processes, watchers, intervals and timeouts.
2. Make temporary folders with `mkdtempSync(join(tmpdir(), ...))` and remove them in `afterAll`. Never write inside the
   repo.
3. Never change module-level state of the code under test (caches, singletons, registries) without putting it back. If
   the code keeps such state, give it a reset and call it in `afterEach`.
4. Never depend on another file having run first or on the order of tests in a file. Each test sets up what it reads.
5. Ports: listen on port 0 and read the port back. Queues: use the socket in `AGENTLAB_TEST_QUEUE` (a Valkey of its own
   per worker) and a key prefix of your own, emptied (`obliterate`) before each test.
6. Read what a shared setup module puts in `process.env` from its exports (the companion's `ROOT`), never from
   `process.env`: the harness puts the environment back after every file, but a module runs once per process.
7. A test that only fails in some orders has a leak. Find it with the printed `--seed` (`bun test --seed=<n> ...`) and
   fix the leak. Never pin the order or add a retry.
