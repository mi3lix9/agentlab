# web

The hub's React app (React, StyleX, Base UI on [Liquid Glass UI](https://github.com/Radwan-Albahrani/liquid-glass-ui),
built with Bun and Vite), a member of the one workspace. The backend that serves it is [`apps/backend`](../backend/docs/hub.md);
a release (`apps/agentctl/src/features/stacks/release.service.ts`) builds this app into `apps/backend/static` and the hub serves it. Its tests live in `tests/web` (unit and e2e) and
`tests/ui` (the design system's).

## Develop and test

Everything runs in pinned containers; only Docker is needed.

```
apps/web/test.sh check            web types, lint, format, unit tests (vitest), production build (FIX=1 autofixes)
apps/web/test.sh build [tag]      build agentlab/hub:<tag> and agentlab/docket:<tag> (default: test-<this checkout>,
                                  which `instance` runs: worktrees side by side never run on each other's builds)
apps/web/test.sh clean [tag]      remove the images `build` made (default: this checkout's)
apps/web/test.sh instance start   a throwaway hub on 127.0.0.1:7189 over example data
                                  (tests/backend/support/hub/instance.ts), with fake agents and host, and a real Docket of its
                                  own on 7239 (tests/backend/support/docket/instance.ts, seeded; POST /test/reset puts the seed
                                  back)
apps/web/test.sh e2e [url] [spec] Playwright click-through, a worker per hub (url: comma-separated; SHOTS=<dir> saves
                                  screenshots; extra args go to playwright)
apps/web/test.sh browser          build, start 6 throwaway hubs (HUBS=<n>) in a free slot, e2e, stop them and remove
                                  its images: runs side by side with other checks, each with its own image, ports and data
apps/web/test.sh all              check, then browser
```

The browser suite runs every `tests/web/*/e2e/*.spec.ts`, `docket.spec.ts` against each hub's own Docket: the page is
the admin's, and a context with `X-Agentlab-User: sara@example.com` is sara's.

The web app's tooling is the workspace's: `bun check` type-checks (TypeScript 7 semantics, every core), `oxlint
--type-aware` lints (the root's `.oxlintrc.web.json`, which also lints `packages/ui`: the typescript-eslint strict and stylistic type-checked rules, React and the
React Compiler rules, jsx-a11y, StyleX through its plugin; type information from TypeScript 7 via `oxlint-tsgolint`),
and `bun fmt` formats (the root `bunfig.toml`). At the root, `bun run typecheck:web` and `bun run lint:web` run the
first two. The npm scripts avoid the names `check` and `fmt`: a script named like a Bun command would shadow Bun's own.

For the web app alone: `apps/web/test.sh instance start`, then `bun install` at the root and `bun run dev` here (it
proxies `/api` to the throwaway hub, or to `HUB_URL`).
