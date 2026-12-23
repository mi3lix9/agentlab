# Looking after a cluster

`agentctl status --json` and `agentctl doctor --json` are the place to start; most problems show up there along with
their fix. Some checks need root to see (the secrets, the firewall): `sudo agentctl doctor --json` includes them.

## Someone can't get in

| What they see                                         | Usually                                                                                                                                                                                                           |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare, tinyauth or Tailscale turns them away     | they're not an owner or admin in the config, or `apply` hasn't run since they were added; on a tailnet, its access controls                                                                                       |
| NetBird: "not set up yet" or "can't tell who you are" | their NetBird user's email isn't an owner or admin (or pin their user id under `[auth.netbird.users]`); the peer has no user, or its login expired; or the gate can't read NetBird (`doctor`: token, API, policy) |
| "Not available" from agentlab                         | they signed in with a different account than the one that owns the agent (check spelling and alias domains); on Cloudflare, `doctor` shows whether the Access application still matches                           |
| "No agent yet"                                        | they may sign in but own no agent: `agentctl agent add`                                                                                                                                                           |
| Onboarding every time                                 | they haven't finished it: one AI sign-in, then Finish, in their dashboard                                                                                                                                         |
| The desktop or phone app won't connect                | on Cloudflare or tinyauth `pair_domain` isn't set, or its DNS record is missing (`cloudflare setup` adds it); or the pairing link expired and needs a new one                                                     |

The gate logs every refusal with its reason: `docker logs` on the gate container.

## An agent isn't well

`status` names the check that fails (Accounts, terminal or T3). The container's logs come next, then the program's own
log inside it: `docker exec -u agent <container> tail -n 100 /home/agent/logs/<t3|accounts|terminal|dockerd>.log`.

A first start downloads Claude Code, Codex and T3 into the agent's home, so it takes a few minutes; `apply` and
`setup` wait for it and `doctor` shows it as still starting. Every download gives up on a stall and retries, so an
agent that stays starting for more than 20 minutes is stuck on something else: its `docker logs` say what, and a
restart usually clears it. With Coolify, a new agent first waits until it's off Coolify's own network (its log says
so); that takes seconds.

If it's memory, the dashboard's agent page shows usage. Heavy jobs wait their turn in the throttle (`journalctl -u
agentlab-throttle`) rather than all running at once; raise an agent's `memory` only when the machine has room under
`limits.total_memory`. `total_memory = "auto"` is the RAM minus `[limits] host_reserve` (15 % by default) and follows the
machine's RAM; an agent's `memory = "auto"` lets it use all of that; `agentctl apply` puts a new cap in place. The services
(hub, gate, edge, Docket, companions, queues) each have a ceiling of `[limits] service_memory` (2g by default), only a
guard against a runaway: a service that reaches it has a leak, so read its log before raising it. Restarting an agent (dashboard → agent → Restart, or `docker restart`) keeps its chats and
files.

## Disk space

`status` shows each disk: the shared pool, or each person's. The janitor tidies twice a day and at once when an
agent's disk passes 90%: worktrees whose chats finished 6 hours ago (any finished one on a disk 70% full or more;
unsaved work is kept as a git ref), package caches, and the agents' Docker leftovers. A PR review's worktrees are
deleted the moment the review is done; it only reads code, so nothing in them is kept. A
person's full disk only stops that person; tell them, or raise `person_size` and `apply`.
Nothing inside someone's workspace gets deleted without asking them or the admin.

The hub's **Manage agents** page (admins only) does the day-to-day changes without a shell: add, resize and
remove agents, set disk sizes, and reclaim space. Each change is an `agentctl` run the host watcher starts in its own
systemd unit (`agentlab-job-<id>`), one at a time and never at the same time as another agentctl change (they wait
for each other's lock); its log streams to the page and stays in `<data>/hub/watch/jobs/`. The hub mounts the
storage root as a whole, so adding or removing an agent never restarts it.

Disks grow and shrink to whatever the config says. To add a person when the disks already fill the host, set
`person_size = "auto"` (the host disk minus `host_reserve`, 15 % by default, split evenly), or lower `person_size`,
then `apply`. Shrinking is safe to run: it never goes below a disk's data plus 10 %, it waits while that person's
agents are mid-turn or the host lacks room, and a failed or interrupted shrink is rolled back from its undo file.
It stops that person's agents for a few minutes, so tell them first; `apply --dry-run` shows each shrink and whom
it stops, and the warnings say why a disk stayed bigger. An `<image>.shrink-undo` file means a shrink stopped
partway: leave the image alone and run `apply`, which checks it and rolls it back. Overlapping sizes are allowed
(the images are sparse) but `doctor` warns, since they could fill the host together.

## Companions

A companion's code belongs to its agent (`<agent path>/workspace/companions/<name>/`, a git repo); the agent changes
and restarts it with its `companion` command, so you normally leave it alone. If one is down after a change, its log is
in `<agent path>/workspace/.companion/<name>/logs/companion.log` with `status.json` beside it; let the owner know, and
their agent can revert and restart. "Not configured" means its agent key is missing (`agentctl apply` writes it). Its
chat apps are the channels it is attached to: their secrets and state are on the owner's Channels page.

Template updates arrive on their own: every `apply` and `update` merges a changed companion template into each
checkout as a commit, restarts the companion, and undoes that merge if it then won't start. `agentctl status` lists
the ones that aren't current: `skipped` means the agent had uncommitted work (tried again next time), `conflict` means
the agent needs to merge it (`git merge template`, resolve, test, commit, restart; `update` starts a chat in the agent
asking it to, once per template version), and `reverted` means the merged
code didn't start (the error is in the line and the companion's log). Don't merge or reset someone's checkout
yourself.

## After a crash or reboot

On Linux, systemd brings everything back: the storage images mount, then Docker restarts every container. On WSL,
Windows has to start the distro first, so `apply` registers two Windows tasks, with their scripts and logs in
`C:\ProgramData\agentlab`:

- `\agentlab\agentlab-boot` attaches `[wsl] vhds`, starts the distro, mounts `[wsl] mounts`, and starts it again
  within 15 s whenever it stops (a crash, Windows killing WSL when RAM runs out, a `wsl --shutdown`), backing off to
  every 5 minutes while it keeps failing. Log: `boot.log`.
- `\agentlab\agentlab-watchdog` probes WSL every 2 minutes; after 3 unanswered probes (about 6 minutes frozen) it runs
  `wsl --shutdown` and the boot task brings everything back. It also restarts a stopped boot task. Each firing is a
  line in `watchdog.jsonl`, which the host turns into one alert after boot; `doctor` shows the last one. Log:
  `watchdog.log`.

- Registering them to start at boot needs admin: run `apply` (or `agentctl wsl setup`) once from a WSL terminal
  opened as administrator. Otherwise they start when you sign in to Windows, and `doctor` says which.
- To keep WSL down on purpose (to compact or copy its disk), disable the boot task, then stop it (the watchdog
  restarts a stopped one, never a disabled one): `Disable-ScheduledTask -TaskPath '\agentlab\' -TaskName
agentlab-boot; Stop-ScheduledTask -TaskPath '\agentlab\' -TaskName agentlab-boot`. After:
  `Enable-ScheduledTask ...; Start-ScheduledTask ...` with the same names.
- Your own boot or watchdog tasks: list them in `[wsl] retire_tasks` and `apply` replaces them (see
  `cluster.example.toml`); `agentctl wsl remove` takes agentlab's tasks away again.

## Backups

Each night at `backups.time` agentlab keeps the T3 databases, the companion databases and the config, for
`keep_days`. They live on the same machine, so for real disaster recovery copy `<data>/backups/` somewhere else.

To keep the sets encrypted, set `backups.recipient` to an age public key (`age1...`; `age-keygen` makes the pair, keep
the private key off the host). Each night is then one `<date>.tar.age` file, and `agentctl backup restore <date>
<agent> --identity <identity file>` opens it. `agentctl install` adds `age` when a recipient is set (`doctor` warns when
it is missing). agentlab does not copy backups off the box: an rclone or restic job of your own reads `<data>/backups`,
and with a recipient set it ships sets that are already encrypted.

## Updates

`agentctl update` pulls the repo (only fast-forward: it stops on local changes rather than merging, except a local
hotfix that upstream now carries word for word, which it drops and pulls back; for any other change the error names
`git stash` to keep it aside or `git checkout -- <files>` to drop it), rebuilds the
images and applies. Agents restart only when something they run changed, and never mid-turn: a busy agent is waited
for up to `[updates] wait_hours`, then `on_busy` decides between `defer` (next time) and `resume` (restart it; T3
picks the cut-off turns back up by itself). `agentctl update --resume` skips the wait and resumes busy agents straight away.
`agentctl status` shows the last run.

- Nightly updates: set `[updates] agentlab = "daily"` and run `agentctl install --only units`; `"off"` stops them. A
  failed night shows in `doctor`.
- A private GitHub repo as `origin` (a company's fork): set `[updates] git_auth = "host-agent"` and the pull uses the
  host agent's own GitHub sign-in, so the machine keeps no deploy key or token of its own. The host agent must be on
  (`[host_agent] enabled = true`) and signed in to GitHub, with read access to the fork: an admin signs it in on the hub
  (Agents → host → Sign-ins). Without that, `agentctl update` stops and says so, and `agentctl doctor` flags it. The
  token reaches git through the environment of that one fetch only; an `origin` that isn't on github.com is fetched
  plainly, with a warning.
- `[updates] deps = "off"` stops the daily dependency upgrade (`deps-upgrade`): no new versions are tried.
- `[updates] signers_file = "/path/allowed_signers"`: `agentctl update` takes only a commit with an SSH signature by a key in
  that file (`git verify-commit`) and refuses another with a message. GPG signatures are refused (that file cannot
  limit who signs with GPG), GitHub's web-flow merge signature included: GitHub's squash and merge buttons sign with its
  GPG key, so merge locally with an SSH-signed commit (or fast-forward to SSH-signed commits). Empty (the default)
  takes any commit.
- Inside each agent, T3, Claude Code and Codex keep themselves current every `agent_tools_hours` (0 turns that off),
  and a new T3 goes live at the next idle moment; the agent's `~/logs/updater.log` has the details.
- In a hurry while someone's mid-turn: `agentctl apply --force` restarts them anyway, after you've warned them.
- `update` needs the repo on the server to be a git clone; a copied folder can't be pulled.
- A deploy that doesn't come up stops the run with each container's state. Old containers named `<hash>_<name>`
  are leftovers from an interrupted deploy: `docker rm` them and run `agentctl apply` again.

## Before installing

`agentctl install` (and so `setup`) first checks that this host has what every step needs: apt with the packages it
installs, a kernel Sysbox runs on, `/dev/kvm` and a Java 17+ runtime for Android. If anything is missing it stops
before changing the host and says what to fix; `agentctl doctor` shows the same checks any time. Java is whichever of
21, 25 or 17 the distro carries (Debian 13 has 21 and 25, Ubuntu 24.04 has 17 and 21).

### What setup checks first

`setup` is meant to finish in one run. Before it changes anything it checks the host and a throwaway container, names
every problem it cannot fix at once (each with a one-line fix), and fixes the rest itself, one log line per fix.
`agentctl doctor` reports the same checks.

Checked first:

- names resolve on the host, and from inside a container on a user-defined network (the case Docker's embedded
  resolver breaks when the host's resolver is a VPN's address containers cannot reach);
- outbound HTTPS (443) to GitHub, the Docker registry, Docker's package repository (when Docker is not installed yet)
  and Cloudflare (when used); outbound HTTP (80) is only a warning, since image builds use HTTPS mirrors;
- the Docker version against the Sysbox version (Docker 29 needs Sysbox 0.7.0 or newer; agentlab pins 0.7.1) and
  `fusermount3` (the `fuse3` package, which Sysbox 0.7 needs and its package does not pull in);
- the sign-in backend answers at the URL as written (NetBird's management API);
- `/etc/docker/daemon.json`: it must be valid JSON, and `userns-remap` conflicts with Sysbox.

Fixed in the same run: containers that cannot resolve names (Docker's `dns` is set in `daemon.json`, keeping every
other key, to the host's resolvers that a container can reach or else `1.1.1.1` and `8.8.8.8`, and Docker restarts),
a stopped Docker (started), a missing or too-old Sysbox and a missing `fuse3` (installed or upgraded to the pin), a
NetBird URL that ends in `/api` (the base is kept once), and the host agent's unit (started and answering before its
T3 projects are added).

Stopped for a person: outbound 443 blocked by a firewall outside the host, an invalid `daemon.json`, `userns-remap`,
a NetBird URL that is not NetBird's. The config is already
written, so fix them and run `agentctl setup` again (at a terminal it waits for Enter and checks again).
