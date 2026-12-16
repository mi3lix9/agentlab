#!/bin/bash
# A release folder of this checkout, for the runtime-only images to mount (apps/agentctl/src/features/stacks/release.service.ts): the tracked and
# new files, the production install and the web app, built in the pinned Bun container like agentctl builds one on a host.
#   release.sh <folder>   (the folder is made; only Docker is needed on the machine)
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../.." && pwd)
dest=${1:?usage: release.sh <folder>}
bun=oven/bun:$(cat "$REPO/.bun-version")
mkdir -p "$dest"
dest=$(cd "$dest" && pwd)
docker volume create --label agentlab.check=1 agentlab-release-bun-cache >/dev/null
# a tracked file deleted in the working tree is not there to read: tar skips it
git -C "$REPO" ls-files -z --cached --others --exclude-standard |
  tar -C "$REPO" --null -T - --ignore-failed-read -cf - 2>/dev/null |
  docker run -i --rm --label agentlab.check=1 -v "$dest:/out" -v agentlab-release-bun-cache:/cache \
    -e BUN_INSTALL_CACHE_DIR=/cache -e OWNER="$(id -u):$(id -g)" -w /out "$bun" sh -c '
    set -e
    tar -xf -
    bun install --frozen-lockfile --production --silent
    bun apps/agentctl/src/features/stacks/release.cli.ts finish /out >/dev/null
    chmod -R a+rX /out
    chown -R "$OWNER" /out'
