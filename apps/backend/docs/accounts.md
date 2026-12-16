# Accounts

The agent's Accounts app: sign-ins, connectors, pairing, devices, onboarding, the hub card, the account pool, code
mode, the waits of chats a usage limit stopped and the companion bridge's server. Fastify inside the agent container on :8790, run from
`/opt/agentlab/app` by the image's Bun (or on the host for the host agent, from the release, with its own workspace and
supervisord). [`image/README.md`](../../../image/README.md) describes what each part does for the agent.

Docket itself is a cluster service now (`entry/docket.ts`). The agent's side of it lives in `src/docket/` and the `runs`, `reviews`, `mentions` and `workspace` features: the Docket
link's agent end (served at `/api/docket/link`, the service dials in), the local MCP relay endpoint the chats'
`docket-mcp` talks to (it adds the companion record the chat speaks for and passes each message over the link),
mention runs (a T3 chat in the companion's role), and the card pipeline (the XState machine in `src/features/runs/machine.ts`:
plan, worktree, draft PR, review by the companion through the bridge or by the agent, fixes, and the merge once the
owner said yes, always as the owner through the agent's own sign-in, never a companion's GitHub App) reporting each
stage back over the link. The owner's comments on a running card reach its work chat (`docket-steer.ts`). The
companion record (role, prompt, model, connectors, bot) stays here in `~/.config/agent/companions.json`; its Docket
part (handle, tools) is sent to the service.

Its queue is the agent's own (Valkey inside the container, `/run/agent/queue.sock`): `pipeline-step`, `mention-run`,
`docket-report` (retried until the service has it), `resume`, `release`. Code mode's connector retries stay a loop in
the `code-mode` service, a process of its own.

The app is moving into features (`src/features/<feature>`, each with its schema, repository, service and controller as
Effect services, composed once in `src/layers.ts`): `chats` (whose each T3 chat is: the companion that started it over
the bridge, the record it speaks for, its mention, the Docket run it works for), `waits` (a stopped chat's wait; its `resume` job is only the
timer), `runs` (the pipeline machine, its moves and reports, which carry `resume_to`, `stop_cause` and `stop_by`),
`reviews` (the hand-over side), `mentions` (the agent side), `workspace`, `sign-ins` (Claude, Codex, GitHub and Expo
sign-ins, onboarding and the account pool), `connectors` (MCP connectors and code mode), `code-index`, `agent-settings`
(the owner's env file and the public URLs), `pairing` (T3 pairing links and devices), `agents` (the hub's card of the
agent) and `watches` (the PR and deploy watches, their machines and jobs). runs.db (Drizzle migrations in `drizzle/`) keeps a copy of itself in
`backups/` before any pending migration runs.

First start after the Python Accounts app (`src/migrate.ts`, once each, backups in `~/.local/state/agent/accounts/.pre-ts/`): the Python resumer's
chats still to be nudged become waits with delayed `resume` jobs; from the Python Docket's files only the companion parts are
read (old personas into companions.json when it was never made, the agent's own chats' tools, the thread grants). Its
boards are not carried over and none of its files is changed or deleted. Keys, settings and companions.json are kept
as they are.

Uses: `@agentlab/core` (serves `bridge.ts`, the agent side of `docket-link.ts` and `docket-steer.ts`; owns
`accounts.ts` and `mcp.ts`; `docket-repo.ts`), `@agentlab/t3`, `@agentlab/platform` (`queue`, `files`, `log`,
`review`).
