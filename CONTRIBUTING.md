# Contributing to agentlab

Thanks for helping. agentlab runs on people's own machines with their code and logins on it, so changes are held to a
simple bar: small, tested, and easy to read.

## Before you start

- **Bugs:** open an issue with what you ran, what you expected, and the output of `agentctl doctor --json` (remove
  anything private first).
- **Features:** open an issue first so we can agree on the shape before you write code. Anything that crosses parts
  (the apps in `apps/`, the packages in `packages/`, the agent image, the host's units) starts as a change to [docs/architecture.md](docs/architecture.md).
- **Security problems:** never in a public issue. See [SECURITY.md](SECURITY.md).

## Making a change

1. Fork, then branch from `main` (`fix/gate-host-case`, `feat/hub-device-names`).
2. Keep the change focused; one pull request, one purpose.
3. Run the checks. They need only Docker:
   ```sh
   scripts/check.sh                   # types, shell and hub (the full tests and browser suite run on CI)
   TESTS=tests/backend/sessions scripts/check.sh tests  # the tests of one app, package, feature or test file, capped
   FIX=1 scripts/check.sh types       # format first, then check types, lint and boundaries
   ```
   `bun install` also sets up the `pre-push` hook (`lefthook.yml`): it checks format, lint and types over what a push
   changes, in a few seconds. Don't skip it with `--no-verify`.
4. Add or update tests for what you changed. Security-relevant code (gate, hub access, firewall, anything that reads
   files agents control) needs a test for the attack it prevents, not just the happy path.
5. Open a pull request against `main` and fill in the template. CI must pass; a maintainer reviews and merges.

`main` is protected: nobody pushes to it directly, history is never rewritten, and every change lands through a
reviewed pull request with green checks.

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/), checked on every pull request:

```
feat(hub): show each paired device's last use
fix(gate): refuse mixed-case hosts that aren't ours
docs(readme): explain the Tailscale-only setup
chore(deps): bump traefik to v3.3.5
```

Types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`, `perf`, `build`. Scopes are the app, package or
folder names (`agentctl`, `host`, `gate`, `hub`, `docket`, `accounts`, `companion`, `image`, `queue`, `skills`) or
`deps`, `readme`. Pull requests are squash-merged, so the
pull request title is the commit message: write it in the same format.

## Dependencies

Each agentlab host moves the workspace's packages, Bun and Valkey itself: a daily job takes versions at least 7 days
old, runs the checks on them and keeps only what passes (`apps/backend/src/features/deps`). Dependabot opens grouped weekly updates
for Actions, the web app's bun packages and the Docker base images. Its
automatic _security_ fix pull requests for the web app fail: they run as npm and can't rewrite `bun.lock`. When an
alert names a web package, bump it in `apps/web/package.json`, run `bun install` at the root to update `bun.lock`, and
check with `apps/web/test.sh all`; or wait for the weekly bun update.

## Code style

- Clean, readable, not over-engineered. Comments say _why_, not what; module headers say why the mechanism exists.
- TypeScript on Bun, one workspace (`apps/`, `packages/`): Fastify and Zod for every API (its contract in
  `packages/core`), Drizzle on `bun:sqlite`, XState for real state machines, BullMQ through `@agentlab/platform/queue` for
  every job. `bun run verify` (`bun check` types, `oxlint --type-aware` lint with warnings denied, `bun fmt` format,
  `scripts/boundaries.ts` and the lint plugin `scripts/lint/agentlab-plugin.ts` for who may import whom) must pass.
  oxlint runs under Bun (`bun --bun oxlint`), which loads the plugin's TypeScript. Every rule holds for every
  file: `scripts/lint/known-breaks.json` stays empty (`scripts/boundaries.ts` fails on an entry): fix a break, never list it; CI's lint
  shards leave the plugin out (its runtime costs every run 0.5-1 s) and `lint (layout)` runs it once over the repo;
  tests are `bun test`, in `tests/<app or package>/<feature>/` (`unit`, `integration`, `e2e`), never beside the
  source. They reach an app's code through the root package.json's `#<app>/*` imports (code never imports a `../`
  path: an app's own files use its `@/` alias for `src/`); what several features of an
  app share is in `tests/<app>/support`, the harness every test loads in `tests/support`.
- Shell: `set -eu`, passes `shellcheck`.
- Web app (`apps/web` and its design system `packages/ui`, their tests in `tests/web` and `tests/ui`): TypeScript, React, StyleX, Base UI; `bun`.
  `apps/web/test.sh check` must pass (types, lint, format, vitest and the production build).
- LF line endings everywhere (`.gitattributes` enforces it).
- Nothing personal in the repo: no real names, emails, domains, IPs, tokens or company details. Tests and examples use
  `example.com`.

## Licence

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
