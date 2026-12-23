# agentctl

Makes one Linux server match `/etc/agentlab/cluster.toml` (or `--config`, or `$AGENTLAB_CONFIG`). `cli/agentctl
setup` is the usual start: it asks a few questions (or takes them as flags), writes the config, puts agentctl on PATH
with an `agentlab` group whose members run the read-only commands without sudo, then installs and starts everything. It checks the host first (DNS, outbound HTTPS, Docker with Sysbox, the sign-in
backend, `daemon.json`), names every problem it cannot fix at once and fixes the rest itself in the same run; see
"What setup checks first" in `skills/agentlab/references/operate.md`.
Commands that change the host re-run themselves through sudo, so nobody types `sudo agentctl` (`src/features/privileges/service.ts`).

```
agentctl setup [--reach me|tailnet|cloudflare|tinyauth] [--admin E] [--domain D] [--people P] [...]
                                        guided: questions, cluster.toml, then init, install, cloudflare, apply
agentctl secret set <name> | list       save a secret from stdin (hidden prompt at a terminal) where agentlab reads it
agentctl init                           PATH link, agentlab group, starter config (never overwrites); setup runs it
agentctl doctor                         every check, each with its fix (root-only ones need sudo)
agentctl install [--only STEP ...]      host setup: host/install/NN-*.sh, then the images
agentctl apply [--dry-run] [--stack S] [--build]
agentctl agent add <id> <email> | remove <id> [--keep-data] [--yes] | list
agentctl companion create <agent> <name> [--display-name X] | remove <agent|-> <name>
agentctl channel add <id> --app A --owner P | remove | list | attach <id> <companion> | detach | pause | resume | restart
agentctl cloudflare setup [--dry-run]
agentctl backup run | list | restore <date> <agent> [--yes] [--identity FILE]
agentctl images build [NAME ...] | pull [NAME ...]
agentctl storage | disk | update [--resume] | status
agentctl host-agent pair [--label L]    a one-time T3 pairing link for the host agent ([host_agent]; the hub has a button)
agentctl host-agent setup [--dry-run] [--root DIR]   the host agent's part of apply alone; --dry-run diffs every file,
                                        --root writes a fresh setup under DIR and starts nothing
agentctl wsl setup [--dry-run]          on WSL: the Windows boot task and freeze watchdog alone (apply's part; [wsl]);
                                        --dry-run diffs the scripts and lists the hand-made tasks it retires
agentctl wsl remove [--dry-run]         on WSL: unregister those tasks and delete their scripts
agentctl config [edit]                  the resolved config; `edit` opens $EDITOR (sudoedit) and validates
```

Built for agents as much as people: only `setup` at a terminal and `secret set` ever ask anything (every setup
answer is also a flag); `--json` prints one JSON object `{ok, exit, error, result, changes, messages, warnings}`;
exit codes are 0 done, 1 failed, 2 needs `--yes`, sudo or a manual step (the error says which). Destructive commands
print their plan and stop without `--yes`. Without a terminal (or with `--json`) elevation uses `sudo -n`; when sudo
wants a password the command exits 2 with `result: {needs: "sudo", command}` instead of waiting on a prompt.

## The launcher and releases

`/usr/local/bin/agentctl` links to `cli/agentctl`, a sh script. It installs the Bun `.bun-version` asks for under
`/opt/agentlab/bun` (the checksum list's signature checked with `cli/bun-release-key.asc`, Bun's release key, and the
checksums read from the signed text only), builds `/opt/agentlab/releases/<commit>-<overlay>` from `git archive HEAD`
with this install's own image, build and Bun pins (`<data>/state/deps/pins.json`: a pull never changes them) plus the
dependency upgrades' accepted overlay (its packages only when it was made against HEAD's lock; otherwise
`<commit>-<overlay>-partial` takes its image, build and Bun pins alone), installs its production
dependencies from the frozen lock, builds the companion template (`dist/companion-template`, with its own `bun.lock`),
builds the hub's web app and each agent command (the previous release's when nothing it is built from changed; for a
command, the files its entry imports; `src/features/stacks/release.cli.ts`) into `apps/backend/static` and `bin/`, and marks the release as built for mounting (`.layout`), keeps the current release, the two used
before it and any a running service still loaded (`releases/.inuse`; never pruning through the `current` link), and runs
`apps/agentctl/src/main.ts` from `current`. Building needs root, through sudo like any host-changing command. Every
host program (the watcher, the throttle broker, the disks unit, the host agent's Accounts app) runs from
`releases/current`, so a checkout's working tree never runs as root.

Run through sudo (root with `SUDO_UID` set), the launcher first checks that the checkout, the config, the releases and
Bun folders and the package cache belong to root alone, so a user whose sudo rule names only the launcher
(`<user> ALL=(root) NOPASSWD: <checkout>/cli/agentctl *`) can't run their own `--config` or code as root; a caller with
full sudo is not held to it. Its git calls on the checkout name only that folder as safe, so a user who is not root can
read the root-owned checkout (`agentctl status`, `update --dry-run`). Keep sudo's default `env_reset` for such a rule
(no `env_keep` or `SETENV` for agentctl): `AGENTLAB_*` variables steer what agentctl runs as root. For a caller it limits,
the launcher sets `AGENTLAB_SUDO_LIMITED=1`, and agentctl holds the folders a command names (`disk remove --archive`,
`host-agent setup --root`) to the same rule.

Run with `python3` (the last Python `agentctl update` re-executes itself that way after its pull), the launcher hands
over to `sh`, so that update carries on into this one: the rest of the run (images, `apply`, which installs the new
units, and the wait for busy agents) is the TypeScript agentctl's. `AGENTLAB_DEV=1` runs the checkout's code on the
Bun on `PATH`.

## Modules

`src/main.ts` parses the command and calls into the commands in `src/features/<feature>/command.ts` (`apply`, `doctor`,
`status`, `updates`, `setup`, `agents`, `companions`, `channels`, `network`, `storage`, `privileges`: they compose the other
features, and no index exports them), which use the features in `src/features/<feature>/` (`stacks`, `updates`, `storage`,
`agents`, `backups`, `deps`, `secrets`,
`network`, `setup`, `host-agent`, `companions`, `safeguards`, `code-index`). A feature's modules are in its `utils/`, and
another feature is reached only through its `index.ts`; the features' graph has no cycles (stacks is the lowest).
What every feature uses is in `src/core`: `Util` (`util.ts`: running commands, files, the clock), `Lock`, `Config`,
`Steps`, `Verified` and `Treehash` are services, built with `make(util)` and handed to the features, never called as
plain functions (a test builds them over a fake Util, as `tests/agentctl/support` does). Its pure helpers are in
`src/core/utils` (`look`, `args`, `tomledit`, `yaml`, ...). The modules
below keep their names.

| Module                                    | What                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config.ts`                               | validation and the resolved config (`cluster.json` is its public part; the schema is `@agentlab/platform/cluster`'s)                                                                                                                                                                                                                                                                                                                            |
| `render.ts`                               | compose files (every stack's queue; a companion's with nothing chat-specific, its chat runs in its person's channels service; the Docket stack), the edge's two-pass routing, the firewall rules                                                                                                                                                                                                                                                |
| `apply/command.ts`                        | folders, storage, networks, secrets (each agent's Docket link key, the gate key's copy for Docket, the hub's key for each companion), rendering, images, deploys, companion seeding                                                                                                                                                                                                                                                             |
| `deploy.ts` / `coolify.ts`                | Compose or Coolify deploys, network joins                                                                                                                                                                                                                                                                                                                                                                                                       |
| `disks.ts`, `diskimages.ts`, `convert.ts` | shared pool / per-person ext4 images (grow-only, never formats a filesystem), unused images, btrfs conversion                                                                                                                                                                                                                                                                                                                                   |
| `network/*.service.ts`                    | finding the account, zone and team from the token; tunnel, DNS, Access applications, the people policy                                                                                                                                                                                                                                                                                                                                          |
| `setup.ts`                                | the guided setup: answers, the cluster.toml it writes, running the steps and pausing for a person                                                                                                                                                                                                                                                                                                                                               |
| `secret.ts`                               | `secret set`: known secrets and where each lives                                                                                                                                                                                                                                                                                                                                                                                                |
| `companions/command.ts`                   | companions agents create and remove (`<data>/state/companions.json`); taking WhatsApp off logs its device out and archives `<data>/whatsapp/<name>`                                                                                                                                                                                                                                                                                             |
| `companions/utils/template.ts`            | the companion template: seeding checkouts, merging template changes, moving a Python checkout to TypeScript                                                                                                                                                                                                                                                                                                                                     |
| `images.ts`                               | building the images from the repo root (and the Valkey the agent image and the host take, from `host/valkey`)                                                                                                                                                                                                                                                                                                                                   |
| `install.ts`                              | `host/install/NN-*.sh` with the release's paths (Bun, Valkey, the release, the checkout)                                                                                                                                                                                                                                                                                                                                                        |
| `stacks/release.cli.ts`                   | the release folder's web app and mount marker (`bun apps/agentctl/src/features/stacks/release.cli.ts finish <folder>`), built once per change of what the web app is built from                                                                                                                                                                                                                                                                 |
| `reload.ts`                               | `reload`: a code deploy without recreating a container. The gate, hub, Docket and each person's channels service run from `releases/current`, mounted read-only; a service whose code key (a hash of the files it runs) moved since it last started (`<data>/state/code.json`) is restarted through Docker, side by side, each behind a health gate; `--dry-run` says which                                                                     |
| `update.ts`                               | `update`: pull, release, images, apply, the wait for busy agents                                                                                                                                                                                                                                                                                                                                                                                |
| `verified.ts`                             | what a run found in order and with which inputs (`<data>/state/verified/`): `update` leaves `apply` out when a full one saw the same release, `cluster.toml`, rendered files and images, and the WSL task query waits for a day or a changed script                                                                                                                                                                                             |
| `pins.ts` / `rollout.ts`                  | the third-party versions (`versions.json`) with their holds; a deploy whose pinned image doesn't come up rolled back (data put back, version held), and the agent image's rollback                                                                                                                                                                                                                                                              |
| `queues.ts`, `backup.ts`                  | every stack's queue (status, failed jobs); backups of T3 chats, companion databases, Docket, queues, the config                                                                                                                                                                                                                                                                                                                                 |
| `tomledit.ts`                             | comment-preserving edits to cluster.toml                                                                                                                                                                                                                                                                                                                                                                                                        |
| `hostagent.ts`                            | the host agent: T3, the Accounts app, its queue and its pool as root on the host under their own supervisord and systemd unit, tools in its own HOME, removed when turned off; the pinned codebase-memory-mcp for its code index in its folder, linked only once installed (the repowise before it removed); T3's defaults and projects, git's safe.directory and the context file from `[host_agent]`, never from a path a container can write |
| `codeindex.ts`                            | the pinned codebase-memory-mcp in every place a coding agent runs (the agent image, each agent's container, the host agent) and each one's code index, as `update`'s "code index" line and `doctor`'s checks; a missing or wrong one or a paused index fails, projects still building don't. Companions run no coding agent                                                                                                                     |
| `machine.ts`                              | the explicit state machines an agent's update step and the HTTPS rollout move through                                                                                                                                                                                                                                                                                                                                                           |

`status` and `doctor` also show a "Dependencies" line (the host's dependency upgrades: last run, packages held back;
doctor warns after 14 days) and the host queue's failed jobs.

Tests: `bun test apps/agentctl` (the launcher's release test runs as root in a git checkout).
