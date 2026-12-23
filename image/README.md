# Agent image

One image for every agent (`agentlab/agent`). `agentctl apply` runs one container from it per person; see
[docs/architecture.md](../docs/architecture.md) for how it is wired into the cluster.

Build: `agentctl images build agent`, or by hand from the repo root with the Valkey from `host/valkey` and the pins in
`versions.json` (Node base, git, ttyd, pctx): `args=(); while IFS= read -r a; do args+=("$a"); done < <(image/build-args)`, then
`docker build "${args[@]}" -f image/Dockerfile .`. Our programs are TypeScript
on the image's own Bun (`/opt/agentlab/bun/bun`, root-owned; the agent's `~/.bun` is for its CLIs): the Accounts app
([`accounts`](../apps/backend/docs/accounts.md)) from `/opt/agentlab/app`, and each command a bundle in
`/usr/local/bin` ([`agent-tools`](../apps/backend/docs/agent-tools.md)). None of that is in the image: the container mounts
the current release (`/opt/agentlab/releases`, read-only), `/opt/agentlab/app` links to its `current`, and each command
links to its bundle in the release's `bin/`. A code deploy restarts only the supervisor programs whose files changed
(`agentctl reload`), so the container, T3 and the chats keep running.

## What's inside

| Program (supervisord)      | Port            | What                                                                                                                                                                                                                                                                                                                                   |
| -------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3`                       | 3773            | T3 Code: the agent's chats (Claude Code, Codex)                                                                                                                                                                                                                                                                                        |
| `accounts`                 | 8790            | Accounts page API: sign-ins, connectors, env vars, pairing links, the hub card, the companion bridge                                                                                                                                                                                                                                   |
| `terminal`                 | 7681            | ttyd web terminal (herdr, or `?arg=shell` for tmux), base path `/_agentlab/terminal`                                                                                                                                                                                                                                                   |
| `xvfb` `vnc` `novnc`       | 6080            | virtual display :99 and its noVNC viewer; on only while a browser or the emulator is open                                                                                                                                                                                                                                              |
| `docker-proxy` `dockerd`   |                 | the agent's own Docker engine (root under Sysbox via one sudo rule, rootless otherwise; see `agent-dockerd`), started on first use, stopped after 15 idle minutes                                                                                                                                                                      |
| `android` `android-reaper` |                 | Android emulator on demand (`android-emulator start`), stopped after 30 minutes without adb use                                                                                                                                                                                                                                        |
| `ios-reaper`               |                 | iOS simulator on demand (`ios-simulator start`), stopped after 30 minutes without use                                                                                                                                                                                                                                                  |
| `browser-reaper`           |                 | closes an idle Chrome and turns the display off                                                                                                                                                                                                                                                                                        |
| `queue`                    |                 | the agent's own queue: Valkey on `/run/agent/queue.sock` (no network), data in `~/.local/state/agent/queue`                                                                                                                                                                                                                            |
| `agent-worker`             |                 | the queue's worker and schedules: `update` refreshes T3, Claude Code, Codex and the other CLIs every `AGENTLAB_UPDATE_HOURS` (installers in `tools.sh`) and restarts only `t3`, only while idle (`AGENTLAB_UPDATE_WAIT_HOURS`, `AGENTLAB_ON_BUSY`); `janitor` stops orphaned processes that sat idle (forgotten dev servers, browsers) |
| `shim-sync`                |                 | keeps the throttle shims in front of the heavy tools that are installed (`agent-shim-sync`)                                                                                                                                                                                                                                            |
| `code-mode`                | 8792 (loopback) | code mode's MCP server, only while code mode is on (below)                                                                                                                                                                                                                                                                             |
| `pool`                     | 3456 (loopback) | this agent's account pool ([TeamClaude](https://github.com/KarpelesLab/teamclaude)); started by the Accounts app once it holds an account, see below                                                                                                                                                                                   |
| `herdr`                    |                 | terminal multiplexer                                                                                                                                                                                                                                                                                                                   |
| `t3-connect`               |                 | keeps T3 Connect off (below): revokes the devices it had trusted and reports its state to the hub card (`agent-t3-connect`)                                                                                                                                                                                                            |

T3 Connect (T3's cloud relay, which reaches an agent through a personal T3 account and skips the gate) is off. The image
ships T3's managed policy, `t3-policy.json` as `/etc/t3code/policy.json` (root-owned, 0644, not writable by the agent
user): `{"schemaVersion": 1, "organization": "agentlab", "limits": {"connect": false}}`, nothing else, so no other T3
setting changes. Validate a change with `t3 policy check image/t3-policy.json` (T3 runs it too and refuses to start on a
policy it can't read, so keep it to what the oldest T3 we run knows: `limits.connect` is there since T3 0.1.7). T3 isn't
in the build (the entrypoint installs it), so `tests/agentctl/stacks/unit/t3-connect.test.ts` pins the file's text.
`[t3] connect = true` in cluster.toml lets a cluster allow it: agentctl then mounts a policy that manages nothing over
the file (`AGENTLAB_T3_CONNECT=1`), and the watch only reports. Otherwise `agent-t3-connect` revokes every device T3
Connect had trusted (one log line with the count, no identities) and keeps `~/.config/agent/t3-connect.json`, which the
hub's card and `agentctl doctor` warn from. The host's firewall also drops an agent's traffic to port 7844, T3 Connect's
tunnel.

Skills: `skills/companion` and `skills/watch` are installed on every start into `~/.claude/skills/` and `$CODEX_HOME/skills/` (default
`~/.codex/skills/`), marked `.agentlab-managed`; a same-named folder without that marker is left alone.

Helpers: every helper goes through T3 (a child thread or a new thread), never the CLIs' own subagent tools.
`claude-managed-settings.json` (`/etc/claude-code/managed-settings.json`, which user and project settings can't override)
denies Claude Code's `Agent`, `Task` and `TeamCreate` and hooks them to `use-t3-threads`; `codex-requirements.toml`
(`/etc/codex/requirements.toml`, which `config.toml` can't override) pins Codex's `multi_agent` and `multi_agent_v2`
features off and hooks its `spawn_agent`, `spawn_agents_on_csv`, `send_input`, `resume_agent`, `wait_agent` and
`close_agent` to the same script. The hook fails with how to do the work in T3: `mcp__t3-code__delegate_task` inside T3,
`t3 thread start` outside it. The deny rules and feature pins are the
hard block; the hook is the message, and a session started with `--bare` or `--safe-mode` skips hooks only.

Review chats only read: the same two files hook every `Bash` and `mcp__*` call to `review-guard` (`features/review-guard`),
which refuses, in a chat whose first message carries the review mark (`REVIEW_MARK`, added to every review brief) and in
the chats it starts, `gh pr|issue review|merge|comment|edit|close|...`, `gh api` with a non-GET method, `-f`/`--field` or
`--input`, `git push`, `curl`/`wget` that send data to GitHub or a chat service, and the write tools of the GitHub, Slack,
mail and chat MCP servers and of T3's GitHub tools. Any other chat passes untouched; so does every read.

Commands for the agents: `android-emulator` and `ios-simulator` (start/stop/status/wipe) and `companion` (list/status/logs/test/restart/
stop/start the companions whose code lives in `/workspace/companions/<name>`; start/stop/restart are requests the
host's watcher answers through `~/.agentlab/requests/` and `~/.agentlab/results/`).

Only the Accounts app opens this agent's T3 (its database, its CLI, its supervisord program, its web page). What the rest
of agentlab asks of it goes through the Accounts app's `runtime` calls (`packages/core/src/runtime.ts`: activity, a ping
poll, whether a turn is in progress, the runs not yet finished, per worktree when its last chat finished, the projects,
a chat started in one, T3's restart and health) behind the owner's key, and the companions' reads
behind their own (`bridge.read`, `record`, `settled`, `routing`, `model`). The hub, the gate, the host, agentctl and the
updater call them; nothing mounts T3's files into another container.

The chats a usage limit stopped (nothing run in them since) are found with when the limit resets,
read from T3's error item or, for an account pool such as TeamClaude ("Quota resets in 2h 37m"), from the chat's own
words (`@agentlab/t3/db`'s limits). The Accounts app's waits (`apps/backend/src/features/waits`)
look every minute and keep a wait with its `resume` job per stopped run that says "continue" to the chat a minute after its reset
(an hour after the stop when nothing says), once per stopped run, for every chat on the agent; T3 resumes a paused turn by itself only when the provider names the reset time.

`agent-worktree-remove` removes the worktrees named on stdin, keeping unsaved work as `refs/agentlab/removed/<name>`
first (after `NOTICE_DAYS` untouched; 0 = at once), or nothing with `DISCARD=1`. The host's janitor runs it for idle
worktrees; the companion bridge's `/api/t3/release` runs it with `DISCARD=1` on a finished PR review's chat and its
workers the moment the review is done (a review only reads the code, so its checkouts hold nothing to keep). The host asks the Accounts app (agentctl before redeploying, shrinking a disk or resuming chats, the janitor before
removing worktrees) instead of opening the database itself, and counts a stopped agent as idle and an agent that
can't answer as busy (no worktrees removed).

Accounts API (the hub draws the UI): sign-ins and connectors (`/api/page`, `/api/state`, `/api/act`), env vars,
`GET /api/onboarding` + `POST /api/onboarding/finish` (needs one AI sign-in; writes `~/.config/agent/onboarded`),
`POST /api/pair {kind: browser|app, label}` (one-time T3 pairing link), `GET /api/devices`, `POST /api/devices/revoke
{id}`, `/api/summary`, and the companion bridge.

Code mode (opt-in per agent, off by default; the Sign-ins page's switch, `/api/act {action: code-mode, on}`) adds one
more MCP server, `code`, to Claude Code and Codex: [pctx](https://github.com/portofcontext/pctx) (pinned in the
Dockerfile by version and checksum), in front of the agent's own connectors, so the model can run many connector
calls as one TypeScript script in pctx's Deno sandbox (no files, environment, network or processes). The direct tools
stay, and the tools that need the owner's OK (`needsOwner` in `apps/backend/src/features/connectors/utils/codeservice.ts`: merges, deletes,
closing, messages and comments, access, deploys, money, or marked destructive) are only direct: left out of pctx and
refused from a script. `apps/backend/src/features/connectors/utils/codemode.ts` owns the switch: the setting
(`~/.config/agent/settings.json`), the two registrations (HTTP, `127.0.0.1:8792/mcp`), the supervisord service
`code-mode` (running only while it is on) and the notes (`<!-- code-mode -->` in `agent-instructions.md`).
`apps/backend/src/features/connectors/utils/codeservice.ts` is the service: one pctx for all chats, and one mcp-remote per connector, each offered to
pctx on its own unix socket (`~/.config/agent/code-mode/`, through `nc`) with all its tools but those that need the
owner's OK. A connector that doesn't answer its handshake in 30 s is left out, named in the server's
instructions and tried again every 5 minutes; a new connector or sign-in is picked up within 10 s. Log:
`~/logs/code-mode.log`.

Claude.ai connectors (opt-in per agent, off by default; the Sign-ins page's switch, `/api/act {action: claudeai-connectors, on}`)
decide whether Claude Code lists the connectors of the owner's claude.ai account (Gmail, Drive, Slack, Linear and so on)
next to the agent's own. Off sets `env.ENABLE_CLAUDEAI_MCP_SERVERS` to `"false"` in `~/.claude/settings.json`; on takes
that value out again, and no other key of the file is touched. Each new Claude session reads the file, so no restart is
needed. The setting is `claudeai_connectors` in `~/.config/agent/settings.json` (missing means off), and the Accounts
app applies it at every start, so a new agent is off from its first run. A value of `ENABLE_CLAUDEAI_MCP_SERVERS` the
owner set themselves, and a settings file that is not JSON, are left alone.
`apps/backend/src/features/connectors/utils/claudeai.ts` owns it. Codex has no claude.ai connectors and is not touched.

The code index (on in every agent; the Sign-ins page's switch, `/api/act {action: code-index, on}`, turns it off)
adds the MCP server `codebase-memory` to Claude Code and Codex:
[codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp), one static binary at
`/usr/local/bin/codebase-memory-mcp` (the portable build, pinned with its checksum in `versions.json` and moved on by
the dependency upgrade under the 7-day rule), with no telemetry and no model calls. Its answers come from a graph of
each T3 project's repository. `apps/backend/src/features/code-index/utils/codeindex.ts` owns the switch: the setting (`code_index` in
`~/.config/agent/settings.json`), the two registrations (stdio, its `scout` tool profile; Codex enables only
`search_graph`, `trace_path`, `get_code_snippet` and `get_file_outline`, ~1.4k tokens of definitions per chat), its
settings (no build when a chat starts, no watcher, no graph UI: only our job builds) and the notes
(`<!-- code-index -->`). `apps/backend/src/features/code-index/utils/job.ts` builds and updates the indexes on the agent's queue
`code-index`, one repository at a time, through `agent-throttle-run` and `ionice -c3`: the first time, after a chat
turn ends with the repository changed (at most every 10 minutes), and nightly, each run stopped after 45 minutes. Each
build gets a daemon of its own, never a chat's. Every repository is indexed; a build whose processes (found by a marker
in their environment, since its daemon and worker leave its process group) use more than 6 GB (or 40% of the agent's
memory limit, when lower) is killed on its own and that repository waits for the nightly run. The indexes live in
`~/.cache/codebase-memory-mcp`, outside every repository (a worktree's chat asks its main checkout's project), and a
run that leaves anything of its own in `git status` fails.

Docket's MCP server, `docket` (always on): the board's operations as tools for the agent's chats (no merge, archive
or stop), served by the Docket service. Claude Code and Codex start it as `/usr/local/bin/docket-mcp`, a stdio relay
that posts each message to the Accounts app on `127.0.0.1:8793/mcp` with the agent's key
(`~/.config/agent/docket-mcp-key`) and the chat's T3 thread (`T3CODE_THREAD_ID`, which T3 sets for each chat); the
Accounts app sends it on over the agent's Docket link. A chat gets the tools of whom it speaks for: a companion's chat
(granted when Docket or the companion's bot starts it) gets the companion's, any other chat the owner's set for the
agent's own chats. The companions themselves are one record each (`~/.config/agent/companions.json`), edited by the
hub and the `companion` command alike.

The channels MCP server, `channels`: the agent's own chats set up the owner's channels (chat-app connections) and
which companions listen on each. `/usr/local/bin/channels-mcp` is the same relay to `127.0.0.1:8793/mcp/channels`,
served by the Accounts app to chats no companion was granted or started; its tools become request files the host
answers.

Claude Code, Codex, T3, herdr, Playwright MCP, mcp-remote, the EAS CLI and TeamClaude are installed into the home
volume on first start and kept on their latest versions by `updater` (`tools.sh`), so the image itself rarely changes.
The npm-published ones come from Bun (`bun add -g`, in `~/.bun`; Bun itself is updated with them); `~/.npm-global`
stays for the agents' own `npm i -g`. Homebrew installs into `/home/linuxbrew`.

The Accounts app has no login of its own, and the agent's companions share its network: each route takes a key. The
owner's routes (sign-ins, pairing and devices, env vars, nudges, companion records) need the Accounts key only the hub
and the gate have (`~/.config/agent/accounts-key`, header `X-Accounts-Key`). The companion bridge (`/api/t3/*`,
`/api/handovers*`) needs that companion's own key (`~/.config/agent/bridge-keys/<name>.key`, header `X-Agent-Key`),
which says which companion calls: it starts chats as itself, reaches only the chats it started (or Docket granted it),
and answers only the hand-overs it took. The jobs API takes either key. Health and the `/` and `/browser` redirects
take none.

## Docket

Docket, the cluster's issue tracker, is its own service ([`docket`](../apps/backend/docs/docket.md)). The agent's side of
it lives in the Accounts app (`apps/backend/src/features/agent-link/`): the Docket link (the service dials
`ws://agent-<id>:8790/api/docket/link` with the agent's link key, since an agent may not open connections to shared
services), the MCP relay above, mention runs (`@qa` on an issue starts a T3 chat here in that companion's role, its
answer posted back as a reply), and the card pipeline: for an issue assigned to this agent, a plan (the owner's OK when
risky), a worktree on the card's branch and a draft PR, a review (by the owner's companion as its GitHub App when it
has one, else a review chat here) with capped fix rounds, then a merge after the owner's OK, always as the owner
through the agent's own GitHub sign-in, never a companion's App. Its jobs run in the agent's own queue.

## Token efficiency mode (rtk)

Every agent's shell command output reaches the model compressed by [rtk](https://github.com/rtk-ai/rtk) (tests, git,
ls, grep, lint, docker): `/usr/local/bin/rtk`, the `rtk-oss` edition (Apache-2.0 only, with every command filter; the
full `rtk` carries BUSL-1.1 code that restricts offering it in a service). It is pinned in `versions.json` by version and
archive checksum and moved on by the dependency upgrade under the 7-day rule, like pctx.

No hook rewrites the model's command (Claude Code in auto mode refuses an action a hook changed and makes the model
send it again). Instead `/usr/local/lib/agent-rtk` holds one wrapper per command rtk filters (`image/rtk-shims`:
`git ls tree find grep rg docker vitest jest pytest playwright tsc eslint prettier ruff mypy cargo go bun npm pnpm
golangci-lint`, from `rtk --help`) and `/etc/agent/load-env.sh` puts that folder first on PATH when
`AGENT_TOOL_SHELL=1`. Only the agents' own tool shells have that variable: Claude Code's Bash tool (a SessionStart hook
in `claude-managed-settings.json` writes it into `CLAUDE_ENV_FILE`, which only Bash commands source, not MCP servers
or hooks) and Codex's shell tool (`shell_environment_policy.set` in `/etc/codex/config.toml`, `image/codex-config.toml`).
T3, the Accounts app, the agent-tools, the companion, supervisord and MCP servers never get it.

A wrapper takes its own folder and `AGENT_TOOL_SHELL` off the environment, then `exec`s `rtk <cmd> "$@"`, so rtk's real tool
never loops back and nothing the command starts (a git hook of `git commit`, a test runner's scripts) sees a wrapper.
It runs the real command instead when the setting is off, rtk is missing, input is piped in (`x | grep y`), the
subcommand has no rtk filter (`git rev-parse`, `bun run`, `docker inspect`) or the output is meant for a program:
`--porcelain`, `-z`, `-print0`, `--format`, `--pretty`, `--json`, `--name-only`, `--show-current`, `-q`, `-exec`, `grep -c/-l`. Exit codes
pass through, rtk falls back to the raw output when a filter fails, and `rtk bypass <cmd>` gives the raw output (the
notes in `agent-instructions.md` say so). `agent-config rtk` writes rtk's own config (Pro hint and telemetry off;
`RTK_TELEMETRY_DISABLED=1` is in the image's environment) and removes the hook older images put in `~/.codex/hooks.json`.
What a model's own script or `$(...)` runs on the tool shell's PATH still passes the wrappers, so only the filters of
human listings are on; machine formats stay raw. No prompt or tool definition changes, so the prompt cache is untouched.

The on/off state is `token_efficiency` in `~/.config/agent/settings.json` (on unless `false`): each wrapper reads it on
every call, `agent-config notes` drops the compression note when it is off. The hub's Token efficiency mode toggle
writes that key through the Accounts app (the same way as `code_index`); nothing else is needed to turn it off.

## Account pool

Each agent can hold several of its owner's Claude and Codex accounts and move to the next before one runs out. The
hub's Sign-ins page adds them (`teamclaude login --token`, `login --codex --no-browser`, driven in tmux like the other
sign-ins), signs them out, pauses them and shows each one's 5-hour and weekly use. The pool is per agent: its config
and tokens live in this agent's `~/.config/teamclaude.json`, and the proxy listens on `127.0.0.1` only.

`apps/backend/src/features/sign-ins/utils/pool.ts` keeps everything in line with that config, on start and after every change:

- `pool` runs only while there is an account (TeamClaude refuses to start without one).
- Claude Code: `env.ANTHROPIC_BASE_URL` in `~/.claude/settings.json` while an enabled Claude account is in the pool.
  T3 starts Claude with the user settings, so new T3 chats and the terminal use it without a T3 restart. Claude Code
  still starts on the agent's own sign-in, which therefore stays.
- Codex: `model_provider` + `[model_providers.agentlab_pool]` in `config.toml` while an enabled Codex account is in it.
- T3: a `cliproxy` usage source on the pool (TeamClaude's `cliproxyApi: "read"`), so T3's Usage tab lists every account.
- `poolQuotaHeaders` hides one account's limit from Claude Code and T3 while another can still take over.

A base URL or Codex provider the owner set themselves is left alone. `agent-worker`'s update restarts the pool onto a
new TeamClaude while T3 is idle.

Heavy commands (installs, builds, tests) pass through the throttle shim (`throttle/shim`, which hands the command to
`agent-throttle-run`), which waits for the host's broker to admit them; the spool lives in
`~/.local/state/agent-throttle/`. Each finished job leaves a line in its `history.jsonl` (the newest few hundred: how
long it waited and ran, what held it longest, whether it ran because the max wait passed), and a wait over 10 s is said
on stderr before the command's output.

## Environment

| Variable                                                                                      | Set by             | Meaning                                                                                                            |
| --------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `AGENT_ID`                                                                                    | compose (required) | the agent's id                                                                                                     |
| `AGENT_OWNER`                                                                                 | compose            | the owner's email, shown on the Accounts page                                                                      |
| `AGENTLAB_DOMAIN`                                                                             | compose            | the cluster domain people reach their agent on (links, pairing)                                                    |
| `AGENTLAB_HUB_URL`                                                                            | compose            | where people open the hub (the Accounts page's `/`, links)                                                        |
| `AGENTLAB_ISOLATION`                                                                          | compose            | `sysbox` or `unconfined`: which Docker engine the agent gets (see `agent-dockerd`)                                 |
| `AGENTLAB_AUTH_MODE`                                                                          | compose            | `cloudflare-access`, `tailscale`, `netbird`, `tinyauth` or `none` (app pairing depends on it)                      |
| `AGENTLAB_SCHEME`, `AGENTLAB_AGENTS_PORT`                                                     | compose            | `https` (`http` with NetBird: plain http over the tunnel) and the port the agents' name is on, if not the scheme's |
| `AGENTLAB_PAIR_HOST`                                                                          | compose            | this agent's host for the T3 app (empty: app pairing unavailable, except on a tailnet)                             |
| `AGENTLAB_PUBLISHED`, `AGENTLAB_PUBLISHED_HUB`                                                | compose            | one-person setups: the host ports its tools (`t3=7101,...`) and the hub are published on, for links                |
| `AGENTLAB_WAIT_NETWORK`                                                                       | compose            | Coolify only: the entrypoint waits until this is the container's only address                                      |
| `AGENTLAB_T3_CONNECT`                                                                         | compose            | `1` when the cluster allows T3 Connect (`[t3] connect = true`); empty: it is off                                   |
| `ANDROID_ENABLED`                                                                             | compose            | `1` to offer the emulator (also needs `/dev/kvm` and the shared SDK)                                               |
| `ANDROID_SYSTEM_IMAGE`                                                                        | compose            | SDK package of the phone image, default `system-images;android-35;google_apis;x86_64`                              |
| `TZ`                                                                                          | compose            | time zone                                                                                                          |
| `DOCKER_IDLE_MINUTES`, `BROWSER_IDLE_MINUTES`, `ANDROID_IDLE_MINUTES`, `JANITOR_IDLE_MINUTES` | optional           | idle timeouts                                                                                                      |

## Volumes and devices

| Path                           | What                                                                                                                                                                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/home/agent`                  | the agent's home: sign-ins, T3 chats (`~/.t3/userdata`), tools, logs, `~/.android`; `~/.config/agent/notes.md` (optional, the owner's) is added to the agent's environment notes on every start, e.g. to tell it about tools of its own |
| `/workspace`                   | repos                                                                                                                                                                                                                                   |
| `/home/linuxbrew`              | Homebrew                                                                                                                                                                                                                                |
| `/etc/t3code` (read-only)      | T3's managed policy: the cluster's `<data>/rendered/t3`, over the image's own `policy.json` (T3 Connect off)                                                                                                                            |
| `/opt/android-sdk` (read-only) | the shared Android SDK from `<data>/shared/android-sdk` (when Android is on)                                                                                                                                                            |
| `/dev/kvm`                     | for the emulator; the agent user (uid 1000) must be able to read and write it                                                                                                                                                           |

Isolation: under `sysbox-runc` no extra options are needed; under `unconfined` (WSL) the container needs
`seccomp=unconfined`, `apparmor=unconfined`, `systempaths=unconfined` and `/dev/fuse` + `/dev/net/tun`. Give it
`shm_size: 1gb` for Chrome.

## Tests

`TESTS=tests/backend/toolbox scripts/check.sh tests` (and the accounts entry's features' folders; it runs them with a Valkey and gcc for the
emulator's preload). The image itself is built in CI.
