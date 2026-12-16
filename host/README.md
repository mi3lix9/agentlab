# host

What `agentctl install` puts on the server itself, outside containers: the units (rendered from `systemd/` with the
cluster's and the release's paths), the install steps, and the host's Valkey. The programs the units run are
[`apps/backend`](../apps/backend/docs/host.md), on Bun from the current release (`/opt/agentlab/releases/current`); every one
reads `<data>/rendered/cluster.json` (`$AGENTLAB_CLUSTER`).

| Folder       | What                                                                                                                                                                                                                                            |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `install/`   | the numbered install steps (exit 2 = a manual step is needed); `15-valkey.sh` builds the host's Valkey, `70-units.sh` renders and starts the units and removes the timers the watcher's schedules replaced                                      |
| `systemd/`   | unit templates: `agentlab.slice`, `agentlab-disks.service` (storage mounts before Docker), `agentlab-queue.service` (the host queue), `agentlab-throttle.service`, `agentlab-watch.service`, `agentlab-firewall.service`, `cloudflared.service` |
| `valkey/`    | the Valkey build for queues outside a Valkey container (the host's, the host agent's, each agent's): one binary on Ubuntu 22.04's glibc, at the version of the stacks' Valkey image                                                             |
| `hostagent/` | the host agent's tool installers (`[host_agent]`)                                                                                                                                                                                               |
| `bin/`       | `agentlab-disks`: the boot-time mounter `agentlab-disks.service` runs (a shell script: Bun and the releases live in the pool it mounts), reading the list `agentctl apply` writes to `<data>/rendered/mounts`                                   |
| `wsl/`       | WSL helpers (autostart on Windows)                                                                                                                                                                                                              |

Agents talk to the host only through files on their own disk: the throttle spool (`~/.local/state/agent-throttle`)
and `~/.agentlab/requests/` (results in `~/.agentlab/results/`). Everything there is read and written through
`@agentlab/platform/files`' safe folder, because a root service that follows an agent's symlink would let it read or overwrite
any host file.
