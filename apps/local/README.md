# agentlab-local

Lets an agentlab agent use a person's own computer. The hub's "Connect your computer" sheet shows one command with
everything in it; running it on that computer does the rest and asks nothing: it installs, pairs with the hub, fetches
cloudflared, starts a background service, opens a Cloudflare quick tunnel, tells the hub where it is, checks the
connector address end to end and prints `Done.` It runs on the person's computer, never on the cluster.

```sh
curl -fsSL https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/local-v0.2.0/apps/local/install.sh | sh -s -- --hub https://relay.example.com --agent sara --code ABCD-2345
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/local-v0.2.0/apps/local/install.ps1))) `
  -Hub https://relay.example.com `
  -Agent sara `
  -Code ABCD-2345
```

The scripts come from a release tag (never `main`) and download that same release's binary for the system, install it only when its SHA-256
matches the release's `SHA256SUMS`, put it on the PATH and run it with the arguments the hub gave. The code is good
once, for 15 minutes.

## Commands

| Command                                                   | What it does                                                                           |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `agentlab-local --hub … --agent … --code …`               | Pairs, then runs in the background (what the hub's command does).                      |
| `agentlab-local`                                          | Starts what is saved in the background (or says it already runs).                      |
| `agentlab-local status`                                   | Whether it runs: process, uptime, address, last check, and the end of its log.         |
| `agentlab-local show`                                     | The connector address and token again.                                                 |
| `agentlab-local stop`                                     | Ends it and keeps it from starting again at sign-in.                                   |
| `agentlab-local rotate`                                   | A new token (told to the hub first; the old one stops working); restarts it.           |
| `agentlab-local uninstall`                                | Stops it, tells the hub, removes its background registration, setup folder and binary. |
| `agentlab-local --foreground`                             | Runs attached to the terminal, for debugging; what the background registration runs.   |
| `--folder <path>` (repeat), `--terminal`, `--name <name>` | With the first two: what to share and what to call this computer.                      |

## What it shares

- **Files only** (the default): `@modelcontextprotocol/server-filesystem`, confined to `agentlab` in the home folder
  (made when it is missing) or the `--folder`s given.
- **Files and terminal** (`--terminal`): `@wonderwhy-er/desktop-commander`, which runs commands as the person; its
  telemetry is turned off.

Both run through the binary's own Bun (`BUN_BE_BUN=1 agentlab-local x --bun <package>@<version>`), pinned, one stdio
process per MCP session. agentlab-local bridges them to Streamable HTTP on `/mcp` on `127.0.0.1` and checks the token (a
bearer header, compared in constant time) on every request before anything else. A quick tunnel can't carry an event
stream, so every answer is plain JSON and the GET stream is refused (405), which the specification allows.

## How the agent reaches it

The connector address is the hub's relay, `https://<relay>/local/<id>/mcp`, and stays the same: a quick tunnel
(`cloudflared tunnel --url`, no account, no login) gets a new address on every start, so the computer reports its
current one to the hub (`POST /local/<id>/report`, bearer: its token) whenever the tunnel opens and then every minute,
and the hub passes the connector's requests on to it (`apps/backend/src/features/computers`). A tunnel that drops is opened again
and its new address reported; nothing to do on either end. After each report it checks the connector address through the
hub: an MCP `initialize` with the token must answer, and one without it must get 401; again every 10 minutes.

cloudflared is fetched into the program's own folder (`bin/` in the setup folder): a pinned release, each download
checked against the SHA-256 pinned in `src/features/tunnel/utils/cloudflared.ts`.

## Running in the background

Starting always hands it to the system, so closing the terminal that started it doesn't stop it, and it comes back
after a restart or sign-in:

- **Linux:** a `systemd --user` unit (`agentlab-local.service`, `Restart=on-failure`) with lingering turned on. Where
  there is no user systemd, a detached process in its own session (`setsid`); that one doesn't come back after a
  restart, and the command says so.
- **macOS:** a launchd agent (`dev.agentlab.local`, `RunAtLoad`, `KeepAlive` on failure).
- **Windows:** a scheduled task (`agentlab-local`) for the person, started at once and at every sign-in. It runs
  `conhost.exe --headless agentlab-local.exe --foreground`, so there is no window or console, and its parent is the
  Task Scheduler, not the PowerShell that started it. It has no time limit and restarts on failure. Where a task can't
  be registered, it is a detached process with its window hidden (no restart after a reboot).

## Where it keeps things

One folder, readable only by the person (0700; the files in it 0600): `$XDG_CONFIG_HOME/agentlab-local` on Linux,
`~/Library/Application Support/agentlab-local` on macOS, `%APPDATA%\agentlab-local` on Windows (`AGENTLAB_LOCAL_HOME`
changes it).

- `config.json`: the setup, the token, the hub's relay address and this computer's id.
- `running.json`: the running instance (pid, start, tunnel, connector address, last check), for `status`.
- `agentlab-local.log`: its log, trimmed to the last 2000 lines.
- `bin/`: cloudflared.

## From the tunnels before 0.2

An install that was reached through Tailscale Funnel, ngrok or a Cloudflare Tunnel is read as the new setup on its
next start, with its token, folders, name and port kept; those tunnels are gone. It has no hub yet, so the service says
so and stops: running the hub's command pairs it (the token it sends is the one the hub keeps), and the sheet shows the
new connector address to paste once. The token doesn't change, so nothing else does either.

## Building and releasing

`bun ../../scripts/build-local.ts [out] [target...]` builds the binaries (`bun build --compile`: macOS arm64 and x64, Linux x64 and
arm64, Windows x64) and their `SHA256SUMS`. A `local-v<version>` tag matching `package.json`'s version runs
`.github/workflows/local-release.yml`: it builds, runs each binary on its own system, and publishes the release with
the install scripts, and `attestations.jsonl`: GitHub build provenance for every file of the release (made by
`actions/attest-build-provenance` in the release job, which alone gets `id-token: write` and `attestations: write`).

### Verifying a release

The install scripts check the SHA-256 and, when the GitHub CLI (`gh`, 2.55 or newer) is installed, the provenance too,
refusing a file that fails it. They need no `gh` sign-in (the release carries its bundle). Without `gh`, or with an older
one, they say so and install on the checksum alone. To check a download by hand:

```sh
gh attestation verify agentlab-local-linux-x64 \
  --repo Radwan-Albahrani/agentlab \
  --bundle attestations.jsonl \
  --signer-workflow Radwan-Albahrani/agentlab/.github/workflows/local-release.yml
```

(Leave out `--bundle` to fetch the attestation from GitHub instead; that needs `gh auth login`.) A release made before
provenance (up to `local-v0.2.0`) has no bundle; its scripts check the checksum only.

Tests are in `tests/local/<feature>/{unit,integration}`.
