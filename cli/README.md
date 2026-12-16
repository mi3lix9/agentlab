# cli

`agentctl`, the launcher `/usr/local/bin/agentctl` links to: it installs Bun, builds the release agentlab runs from and
starts agentctl there. The CLI itself is [`apps/agentctl`](../apps/agentctl/README.md).

| File                  | What                                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `agentctl`            | the launcher (sh; also starts when run with `python3`, as the last Python update does, and hands over to `sh`) |
| `bun-release-key.asc` | Bun's release signing key: the launcher and the host's dependency upgrades check Bun's checksum list with it   |
