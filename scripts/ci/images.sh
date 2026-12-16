#!/bin/bash
# What a browser shard needs before its tests: the Playwright image, the hub's and Docket's images and the release
# folder they run from, all at once. Each task says when it is ready; one that outlives LIMIT seconds (it takes 30 to
# 60) fails the step, naming it and what Docker and the host were doing, in place of the job's silent 5-minute cancel.
#   images.sh <release folder>
set -uo pipefail
REPO=$(cd "$(dirname "$0")/../.." && pwd)
dest=${1:?usage: images.sh <release folder>}
LIMIT=${LIMIT:-150}
playwright=$(sed -n 's/^PLAYWRIGHT=\([^ ]*\).*/\1/p' "$REPO/apps/web/test.sh")
bun=oven/bun:$(cat "$REPO/.bun-version")

names=() pids=()
# task <name> <command...>: runs in the background and says when it ends
task() {
  local name=$1
  shift
  (
    start=$SECONDS
    "$@" >/dev/null || { echo "images: $name failed after $((SECONDS - start)) s"; exit 1; }
    echo "images: $name ready in $((SECONDS - start)) s"
  ) &
  names+=("$name")
  pids+=($!)
}

# the one pull of the Bun image: the release's `docker run` would pull it itself, racing a pull of its own
release() {
  docker pull -q "$bun" && "$REPO/scripts/ci/release.sh" "$dest"
}

task playwright docker pull -q "$playwright"
task release release
for app in hub docket; do
  task "$app image" docker build -q -t "agentlab/$app:ci" -f "$REPO/apps/backend/docker/$app.Dockerfile" "$REPO"
done

failed=0
while :; do
  running=()
  for i in "${!pids[@]}"; do
    [ -n "${pids[i]}" ] || continue
    if kill -0 "${pids[i]}" 2>/dev/null; then
      running+=("${names[i]}")
    else
      wait "${pids[i]}" || failed=1
      pids[i]=''
    fi
  done
  [ "${#running[@]}" -gt 0 ] || exit "$failed"
  if [ "$SECONDS" -ge "$LIMIT" ]; then
    echo "images: still running after ${LIMIT} s: ${running[*]}" >&2
    docker ps -a >&2
    pgrep -af 'docker (pull|build|run|volume)|bun install|release' >&2
    exit 1
  fi
  sleep 0.5
done
