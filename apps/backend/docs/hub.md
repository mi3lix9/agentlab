# hub

The cluster's dashboard at `hub_domain`: a Fastify backend (`src/server.ts`, JSON API in `src/api.ts`) serving the
React app built from [`apps/web`](../../web/README.md). Everyone with an agent uses it, scoped to their own agents and
those agents' companions; admins see everyone's status plus the cluster screens (Services, Configs, Secrets, Notifications,
Display). See [docs/architecture.md](../../../docs/architecture.md) → "Your hub". Its own queue (`push`, `asks`) carries
web pushes, Bark pings and asks to companions.

Docket is its own service: the hub forwards `/api/docket/*` to it (network `agentlab-docket`) with the gate's proof, so
the service scopes them itself; it takes Docket's `notify` calls on `:8081` (a teammate's @mention: a push and a
Needs-you row, counts only) and asks it for each viewer's Docket needs.

Uses: `@agentlab/core` (calls agents, companions, the host and Docket; owns `hub.ts`, what it serves the web app and
Docket's `notify`), `@agentlab/platform` (`auth`: checks proofs, scopes every route; `cluster`, `queue`, `files`,
`log`, `changes`, `companion`: companion.db and config.db).

## How it decides who you are

The edge's second pass sets `X-Agentlab-User` after the gate checked the sign-in (and strips any client copy first).
In every signed-in mode the hub trusts that header only together with a valid `X-Agentlab-Proof`: the gate's HMAC over
User/Admin/Agent, good for two minutes (`@agentlab/platform/auth`), checked with the gate's `session.key` at `HUB_GATE_KEY`
(default `/secrets/gate/session.key`). Without that key nobody gets in. The email becomes a viewer (admin from
`auth.admins`, owned agents by `owner`); every route and screen asks it, so someone else's agent or companion is never
sent and its routes answer 403. With `auth.mode = "none"` the hub only answers when started with `HUB_ALLOW_NONE=1`
(local testing).

A companion's chat apps are the channels it is attached to: connecting, pairing and a channel's secrets are on the
Channels page, each a request to the person's channels service with their control key. Linking a WhatsApp channel to a
phone is its owner's alone, never an admin's: the account linked is whom its companions act as. The hub never talks to
a WhatsApp bridge. Asks reach a companion's API with the key in its secrets folder (`hub-key.txt`).

## Live updates and notifications

`/api/events` is a server-sent stream: every few seconds it names the viewer's screens that changed, and the page
refetches only those; without it (or in a hidden tab) the pages poll. The web app is installable; its service worker
only serves an offline page and shows notifications, never caching what the hub says. Web push sends one notification
per case when a decision starts waiting on its owner (who and where, never the message); each person turns it on per
device on the Notifications page. On an iPhone that works only from the Home Screen, never in a Safari tab.

## What it reads

| Env                                  | Default                                                           | What                                                                                                                                                                                                                                                                                                         |
| ------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `HUB_CONFIG`                         | `/etc/agentlab/cluster.json`                                      | the rendered cluster (re-read when it changes)                                                                                                                                                                                                                                                               |
| `HUB_HOST_SOCKET`                    | `/host/host.sock`                                                 | the host API (`<data>/hub/host.sock`): usage, containers, events, logs, Manage jobs, schedules                                                                                                                                                                                                               |
| `HUB_DOCKET_URL`                     | `http://docket:8080`                                              | the Docket service                                                                                                                                                                                                                                                                                           |
| `RENDERED_DIR`                       | `/rendered`                                                       | `<data>/rendered` (read-only): the compose files the Configs screen shows                                                                                                                                                                                                                                    |
| `COMPANIONS_DIR`                     | `/companions`                                                     | `<data>/companions`: what each companion publishes, and the `config.db` the hub writes for it (its home and paused channels, each channel's features, its instructions, where each kind of notice goes and the routing rules, whose Try it runs the companion's own policy from `@agentlab/companion-store`) |
| `SECRETS_DIR`                        | `/secrets`                                                        | `<data>/secrets`; a companion's own in `companions/<name>/` (`@agentlab/platform/cluster`'s secrets map says what each is)                                                                                                                                                                                   |
| `AGENTS_DIR`                         | empty                                                             | `<data>/agents`: companion logs and status in each workspace, T3 databases for pushes                                                                                                                                                                                                                        |
| `NOTIFY_DATA`                        | `/data`                                                           | the hub's own state: `hub.db` (display settings, push settings and subscriptions, what was sent, snoozed rows) and the web push key                                                                                                                                                                          |
| `AGENTLAB_QUEUE`                     | required                                                          | the hub's queue (a unix socket)                                                                                                                                                                                                                                                                              |
| `BARK_URL`, `BARK_PUBLIC`            | empty                                                             | optional phone pushes through a Bark server; off when empty                                                                                                                                                                                                                                                  |
| `HUB_AGENT_URL`, `HUB_COMPANION_URL` | each agent's `upstream` + `:8790`; `http://companion-{name}:8792` | tests: other URL templates                                                                                                                                                                                                                                                                                   |

## Its state: hub.db

`<data>/hub.db` (`NOTIFY_DATA`) holds what the hub keeps, keyed by the person's real email: web push subscriptions, Bark
devices and their alert switches, the log of what went to a phone, what each sender already sent (so a restart repeats
nothing), the rows a person snoozed, and the display settings (keyed by id: `agent:<id>`, `companion:<id>`, or the name
of a part of the page). Migrations are drizzle's (`drizzle/`), recorded, and a `VACUUM INTO` copy of the file is kept in
`<data>/backups/` before one changes it.

The first start of hub v2 moves the old per-person files in (`src/import.ts`): `push/<person>.json`,
`notify/<person>.json` and `.log.json`, `notify/alerts-seen.json`, `inbox/<person>.json` and `display.json`. A file is
matched to a person of the cluster by the safe form of its name; each import reads its rows back before it commits and is
recorded, then the file moves to `<data>/.pre-redesign/` with its path kept. A file nobody matches stays where it is and
is logged. The VAPID key (`push/vapid.pem`) stays as it is, so browsers' subscriptions stay bound to it. Each companion's
`config.db` gains Drizzle's journal on the first start (`src/migrate.ts`, recorded in `<data>/.migrations.json`), its
tables unchanged and the Python file copied first to `<companions>/<name>/.pre-ts-hub/<step>/config.db` (the companion's
own `.pre-ts` is its to write). The secrets keep the Python hub's bytes. A companion's settings live only in its companion.db; the hub reads them there
and changes them through the companion's API (`POST /api/hub/settings`, with the version it read).

Web push to a person is looked at when Docket tells a change, and by a 30 s sweep for the sources that tell nothing yet;
the phone-ping loop keeps its 4 s poll until the Accounts apps serve a `chat` changes topic.

## Tests

`TESTS=tests/backend/hub scripts/check.sh tests` (the queue tests need a Valkey at `AGENTLAB_TEST_QUEUE`; without one they are skipped).
`tests/backend/companions/unit/golden.test.ts` holds the screens to what the Python hub sent
(`tests/backend/support/hub/fixtures/python/golden_screens.json`). `tests/backend/support/hub/instance.ts` is the throwaway hub the
browser suite clicks through (`apps/web/test.sh instance`).
