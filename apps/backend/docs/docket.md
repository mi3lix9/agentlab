# Docket

Docket as a standalone issue tracker for the whole cluster: team boards its members share (roles owner, member,
viewer per board) and each person's private boards (theirs alone; admins get counts, never contents). Issues are
assigned to people or to a person's agent, optionally in one of its companions' roles. Linear sync is optional, per
board. Its own deploy target: the `agentlab-docket` stack (container `docket`, uid 10002, on :8080, its notices to the hub's :8081, its own Valkey
`queue` with no network, its folder `<data>/queues/docket`), its own database (`<data>/docket/docket.db`, Drizzle on
`bun:sqlite`), its own secrets (`<data>/secrets/docket/`: its copy of the gate's key `gate.key`, each agent's link key,
each board's Linear key). Boards of the agent-level Docket that came before it are not carried over (nobody used it).

- People reach it only through the hub (network `agentlab-docket`, the hub and this service alone), which forwards the
  gate's proof; the service checks the proof itself and scopes every route from it.
- Agents are reached through the Docket link (`@agentlab/core/docket-link`): the service dials into each agent's
  Accounts app over the agent's own network, because an agent may not open connections to shared services. An agent
  sees and works only issues assigned to it and boards its owner gave it, with the tools its owner turned on (a
  companion's own set in that companion's chats), all checked here. The MCP server lives here; agents relay to it.
- @mentions of people notify them in their hub (a push and a Needs-you row, counts only); @mentions of companions
  run on the mentioning person's own agent. The card pipeline runs in the assignee agent and reports back here; a
  merge waits for the agent owner's OK and a 6 s Undo (a delayed job here, removed by Undo).

Its queue (`docket`): `dispatch` (each call to an agent: mention runs, run starts, decisions, stops, the owner's
comments to a working run; retried until the agent has it), `merge-ok` (the 6 s Undo), `notify` (to the hub),
`linear-sync` (a scheduler per board with Linear on), `linear-push` (one change), `linear-import` (a board made from a
Linear team: its first pull, the whole team, its progress followed by whoever imported it; the scheduler starts after
it), `linear-repair` (every linked issue read again, its progress on the board) and `linear-resync` (a second scheduler
per board, every 6 hours: it queues the board's `linear-repair`, never beside one already there). A call whose last
try failed shows
on its issue (`features/agent-link/calls.service.ts`, over the runs' `call.service.ts` and the mentions' report: a start
waits for its agent, a stop shows stuck, the answer is asked again, the mention failed in its thread), and only the
agent's owner sends it again from the hub, which puts the request back in line.

`entry/docket.ts` is the layers, the routes and the start, nothing else. `docketOf(base, jobs, edge, settings)` builds
every feature's service over the Docket base, the jobs (the queue's, or a recorder in tests) and the edge (files,
Linear keys, Linear); where a lower feature needs something an upper one has, it declares a port service and the upper
feature's `index.ts` fills it (`InboxPortsLayer`, `MentionsPortsLayer`, `RunsPortsLayer`, `IssuesPortsLayer`, ...).
`buildApp` registers the routes, and `program` runs one ManagedRuntime for the workers, the links and the apps.

A run is its agent's alone to move. `run_view` keeps it as the agent last reported it (one row per run, written only by
its reports); `run_requests` keeps what Docket asked of it (start, stop, decide, resume, steer: queued, sent, done once
a report shows it taken, or refused). A card shows the two together (`features/runs/utils/view.ts`), and a resume goes
by the run's id. The code is in `src/features/` (runs, agent-link, mentions, issues).

An agent runs an issue without asking only on its owner's words: one a colleague, an agent or Linear wrote (or changed
since the owner last did or OK'd it) waits for the owner's Start.

Uses: `@agentlab/core` (owns `docket.ts`, `docket-model.ts` and `docket-repo.ts`, what the hub calls, and the service
side of `docket-link.ts`), `@agentlab/platform` (`auth`, `cluster`, `queue`, `files`, `log`,
`changes`).

## Tests

`TESTS=tests/backend/boards scripts/check.sh tests` (and the other Docket features' folders), against fake agents on the link and a fake Linear; the queue tests need a Valkey at
`AGENTLAB_TEST_QUEUE`. What runs inside the agent (the plan/PR/review/fix loop, merges, the MCP relay) is tested in
the accounts entry's features; the service side of each is tested here.
