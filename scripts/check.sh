#!/bin/bash
# Check every part of the repo in pinned containers, so only Docker is needed and every machine (and CI) checks with
# the same tools. Usage: scripts/check.sh [part ...]   parts: types tests shell hub channels browser
#   types    the TypeScript workspace but the web app (apps/, packages/, scripts/): types, lint, format, boundaries
#   tests    its tests under tests/ (TESTS=<folders or files>: only those), each folder in a `bun test` of its own, the
#            queue tests on a real Valkey of their own
#   shell    shellcheck over every shell script
#   hub      the hub's web app: types, lint, format, unit tests, production build (apps/web/test.sh check)
#   channels the channels image with its real transports against fakes of their far ends (tests/backend/channels/e2e)
#   browser  the hub's image over the example data, clicked through in Playwright (apps/web/test.sh browser;
#            SPEC=<file>: only that spec, one of tests/web/*/e2e)
# FIX=1 formats the workspace and lets the web app's linter fix first. CHECK_MEMORY=6g caps the checks' containers.
# Parts run side by side; each prints its output when done, in order.
# Outside CI (`CI` unset: the homelab, a laptop) the full suites never run: a `bun test` over the workspace once grew to
# 28 GB and took the homelab down. They run on GitHub Actions; here `tests` takes one app's or package's tests, one
# feature's or one test file (TESTS=tests/agentctl, TESTS=tests/backend/deps, TESTS=tests/backend/deps/unit/deps-machine.test.ts)
# and `browser` one spec (SPEC=docket.spec.ts), each capped
# (CHECK_MEMORY, default 3g, and LIMIT_S, default 900 s); with no parts it runs types, shell and hub, capped.
set -uo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
SHELLCHECK=koalaman/shellcheck-alpine:v0.10.0
BUN_IMAGE=oven/bun:$(cat "$REPO/.bun-version")  # the floor every target runs; the dependency job moves it
VALKEY_IMAGE=$(sed -n 's/^ *"valkey": *"\([^"]*\)",\{0,1\}$/\1/p' "$REPO/versions.json")
if [ -z "${CI:-}" ]; then  # not on CI: every check is capped and stopped when it runs long
  export CHECK_MEMORY=${CHECK_MEMORY:-3g}
  LIMIT_S=${LIMIT_S:-900}
fi
# an array that may be empty expands as ${a[@]+"${a[@]}"}: under `set -u`, bash 3.2 (macOS) calls an empty one unbound
POOL=()  # on an agentlab host the checks' containers share the agents' memory pool (builds run in BuildKit, outside it),
# each capped with no swap: a check never takes the serving host
[ -d /sys/fs/cgroup/agentlab.slice ] &&
  POOL=(--cgroup-parent=agentlab.slice --memory "${CHECK_MEMORY:-6g}" --memory-swap "${CHECK_MEMORY:-6g}")

# Where the full suites run instead, and how to follow them.
on_ci() {
  local repo
  repo=$(git -C "$REPO" remote get-url origin 2>/dev/null | sed -E 's#^(git@|https://)github\.com[:/]##; s#\.git$##')
  echo "refused: $1 never runs outside CI (a full run once took the homelab down); it runs on GitHub Actions:"
  echo "  gh run watch \$(gh run list -L1 --json databaseId -q '.[0].databaseId')   or   https://github.com/${repo}/actions"
  echo "  here, one at a time and capped: $2"
  return 1
}

# The folders `tests` runs, each in a `bun test` of its own: TESTS's folders and files, with tests split into its
# folders (tests/web and tests/ui are Vitest's, tests/support the harness).
test_targets() {
  local t d
  for t in ${TESTS:-tests}; do
    case "${t%/}" in
      tests)
        for d in "$REPO"/tests/*/; do
          d=${d#"$REPO/"}
          case "$d" in tests/web/ | tests/ui/ | tests/support/) ;; *) echo "./${d%/}" ;; esac
        done ;;
      *) echo "./${t%/}" ;;
    esac
  done
}

shell_scripts() {  # every shell script: a sh or bash shebang, or a `# shellcheck shell=` line (files that are sourced)
  local f
  (cd "$REPO" && find . \( -name .git -o -name node_modules -o -path ./apps/web/dist -o -path ./dist \) -prune -o -type f -print) |
    sort | while read -r f; do
      { head -n1 "$REPO/$f" | grep -qE '^#!.*[/ ](ba)?sh( |$)' || grep -q '^# shellcheck shell=' "$REPO/$f"; } &&
        echo "${f#./}"
    done
}
part_shell() {
  local files=() f
  while IFS= read -r f; do files+=("$f"); done < <(shell_scripts)
  docker run ${POOL[@]+"${POOL[@]}"} --label agentlab.check=1 --rm -v "$REPO:/repo:ro" -w /repo "$SHELLCHECK" sh -c \
    'shellcheck -x -P SCRIPTDIR "$@" && echo "shellcheck ok ($# scripts)"' _ "${files[@]}"
}
part_hub() { "$REPO/apps/web/test.sh" check; }
part_channels() {  # the channels image on a container network against its far ends; the test runs on this host's Bun
  local tag="agentlab/channels:check-$$-$RANDOM"  # (it mounts host folders into the containers it starts)
  command -v bun >/dev/null || { echo "channels: needs Bun on this host"; return 1; }
  local release
  release=$(mktemp -d "${TMPDIR:-/tmp}/agentlab-release-XXXXXX")
  # shellcheck disable=SC2064  # the tag is fixed now; each part runs in a subshell of its own, so this trap is its own
  trap "docker rmi '$tag' >/dev/null 2>&1; rm -rf '$release'" EXIT
  # the image holds only the runtime: the service's code is a release folder, mounted into it
  docker build -q --label agentlab.check=1 -t "$tag" -f "$REPO/apps/backend/docker/channels.Dockerfile" "$REPO" >/dev/null || return 1
  "$REPO/scripts/ci/release.sh" "$release" || return 1
  # bunfig.toml leaves the e2e folders out of a plain run; this run names its own ignore list instead
  (cd "$REPO" && AGENTLAB_CHANNELS_IMAGE="$tag" AGENTLAB_CHANNELS_RELEASE="$release" bun test \
    --path-ignore-patterns='tests/web/**' --timeout 180000 ./tests/backend/channels/e2e)
}
part_browser() {
  if [ -n "${CI:-}" ]; then
    "$REPO/apps/web/test.sh" browser
  elif [ -n "${SPEC:-}" ] && compgen -G "$REPO/tests/web/*/e2e/${SPEC}" >/dev/null; then
    HUBS=1 "$REPO/apps/web/test.sh" browser "$SPEC"
  else
    on_ci "the browser suite" "SPEC=<one spec in tests/web/*/e2e> scripts/check.sh browser"
  fi
}

# A cache volume kept between runs, labelled so agentlab's GC can remove it while no check uses it (a bare `-v name:`
# would make it unlabelled). On an agentlab host (AGENTLAB_CHECK_VOLUMES) it is bound to a folder in the agents' pool
# instead, so the pool's cap holds it.
cache_volume() {
  if [ -n "${AGENTLAB_CHECK_VOLUMES:-}" ]; then
    mkdir -p "${AGENTLAB_CHECK_VOLUMES}/$1"
    docker volume create --label agentlab.check=1 --label agentlab.pool=1 --opt type=none --opt o=bind \
      --opt "device=${AGENTLAB_CHECK_VOLUMES}/$1" "$1" >/dev/null 2>&1 || true
  else
    docker volume create --label agentlab.check=1 "$1" >/dev/null 2>&1 || true
  fi
}

ts_image() {  # the Bun image with what the tests run beside Bun: git (template and worktree tests), gcc (the
  # emulator's non-dumpable preload), python3 (agentctl's launcher as the last Python update runs it), gpg, unzip and
  # curl (the install script's test)
  local image="agentlab-check-ts:${BUN_IMAGE##*:}"
  docker build -q --label agentlab.check=1 -t "$image" - >/dev/null <<DOCKERFILE || return 1
FROM $BUN_IMAGE
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      git gcc libc6-dev python3 gnupg unzip curl ca-certificates >/dev/null && rm -rf /var/lib/apt/lists/*
DOCKERFILE
  echo "$image"
}
in_ts() {  # in_ts [docker args...] -- <commands>: run in a copy of the repo with the workspace installed
  # the copy is needed as bun install writes node_modules next to it; the web app's types come along for the tests
  # that hold them to the contracts (`hub` checks the web app itself)
  local image args=()
  image=$(ts_image) || return 1
  while [ "$1" != -- ]; do args+=("$1"); shift; done
  shift
  if [ -n "${CHECK_MEMORY:-}" ]; then  # a cap, no swap and a small CPU share (always outside CI)
    args+=(--memory "$CHECK_MEMORY" --memory-swap "$CHECK_MEMORY" --cpu-shares 205)
  fi
  cache_volume agentlab-check-ts-cache
  docker run ${POOL[@]+"${POOL[@]}"} --label agentlab.check=1 --rm -v "$REPO:/repo:ro" -v agentlab-check-ts-cache:/cache \
    -e BUN_INSTALL_CACHE_DIR=/cache ${args[@]+"${args[@]}"} "$image" bash -c "
      set -eo pipefail
      mkdir /work
      tar -C /repo --exclude=./.git --exclude=node_modules --exclude=./dist -cf - . | tar -C /work -xf -
      cd /work && bun install --frozen-lockfile >/dev/null
      $1"
}
part_types() {
  if [ -n "${FIX:-}" ]; then  # Bun's own formatter needs no installed packages
    docker run ${POOL[@]+"${POOL[@]}"} --label agentlab.check=1 --rm -v "$REPO:/repo" -w /repo "$BUN_IMAGE" bun run format \
      >/dev/null || return 1
  fi
  in_ts -- '
    bun run typecheck
    echo "types ok"
    bun run lint
    bun run format:check
    echo "format ok"
    bun run boundaries
    bun run arch-check'
}
# Removes the test Valkeys (and volumes) of runs whose script is gone: one killed before its traps could run leaves them.
# The run's name carries its script's pid: agentlab-check-tests-<pid>-<n>[-bun].
reap_stale_tests() {
  local name pid
  for name in $(docker ps -a --filter name='^agentlab-check-tests-' --format '{{.Names}}'); do
    pid=${name#agentlab-check-tests-}
    pid=${pid%%-*}
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    kill -0 "$pid" 2>/dev/null && continue
    docker rm -f -v "$name" >/dev/null 2>&1
    docker volume rm "${name%-bun}" >/dev/null 2>&1
  done
}
part_tests() {
  local run="agentlab-check-tests-$$-$RANDOM" targets
  local scope='^(tests/[^/[:space:]]+(/[^/[:space:]]+)?/?|tests/[^[:space:]]+\.test\.ts)$'  # in a variable: bash 3.2 parses it
  if [ -z "${CI:-}" ] && { ! [[ "${TESTS:-}" =~ $scope ]] ||
    [ ! -e "$REPO/$TESTS" ]; }; then
    on_ci "the full test suite" "TESTS=<one app's, package's or feature's tests, or a test file> scripts/check.sh tests"
    return
  fi
  targets=$(test_targets | tr '\n' ' ')
  # shellcheck disable=SC2064  # the name is fixed now; each part runs in a subshell of its own, so this trap is its own
  trap "docker rm -f -v '$run' '$run-bun' >/dev/null 2>&1; docker volume rm '$run' >/dev/null 2>&1" EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  reap_stale_tests
  docker volume create --label agentlab.check=1 "$run" >/dev/null
  docker run ${POOL[@]+"${POOL[@]}"} -d --rm --name "$run" --label agentlab.check=1 --network none -v "$run:/data" "$VALKEY_IMAGE" \
    valkey-server --port 0 --unixsocket /data/valkey.sock --unixsocketperm 777 --save '' --appendonly no >/dev/null
  # shellcheck disable=SC2016  # expanded in the container; a test that builds a whole hub takes seconds under load
  # (a setDefaultTimeout in a shared helper only reaches the first file that imports it). Each folder in a process of
  # its own, so one app's leak never stacks on another's; timeout 0 is none (CI has its job's own)
  # the test guard (tests/support/guard.ts) kills a bun test past AGENTLAB_TEST_RSS_MB, well before the container's cap
  # in the background and waited for: a signal's trap runs at once, not after the container ends (the trap removes it by name)
  in_ts --name "$run-bun" -v "$run:/queue" -e AGENTLAB_TEST_QUEUE=/queue/valkey.sock -e TARGETS="$targets" \
    -e LIMIT_S="${LIMIT_S:-0}" -e AGENTLAB_TEST_RSS_MB="${AGENTLAB_TEST_RSS_MB:-1536}" -- '
    for _ in $(seq 50); do [ -S /queue/valkey.sock ] && break; sleep 0.1; done
    rc=0
    for t in $TARGETS; do
      echo "== bun test $t"
      timeout "$LIMIT_S" bun test --timeout 30000 "$t" 2>&1 || rc=1
    done
    exit $rc' &
  wait $!
}

parts=("$@")
if [ ${#parts[@]} -eq 0 ]; then
  parts=(types tests shell hub browser)
  [ -z "${CI:-}" ] && parts=(types shell hub) && echo "the tests and the browser suite run on CI (gh run watch)"
fi
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
# a stop reaches the parts (background jobs ignore SIGINT) so each one's trap removes its containers
trap 'kill -TERM $(jobs -p) 2>/dev/null; wait; exit 143' INT TERM HUP
failed=()
run() { "part_$1" >"$out/$1.log" 2>&1; echo $? >"$out/$1.rc"; }
for p in "${parts[@]}"; do  # types alone first: with FIX it rewrites what the other parts read
  [ "$p" = types ] && [ -n "${FIX:-}" ] && run types
done
for p in "${parts[@]}"; do
  # an `if`, not `a && run &`: that list's subshell would ignore the stop's TERM before the part's trap could run
  if [ "$p" != types ] || [ -z "${FIX:-}" ]; then run "$p" & fi
done
wait
for p in "${parts[@]}"; do
  echo "== $p"
  cat "$out/$p.log"
  [ "$(cat "$out/$p.rc")" = 0 ] || failed+=("$p")
done
if [ ${#failed[@]} -gt 0 ]; then
  echo "FAILED: ${failed[*]}"
  exit 1
fi
echo "all checks passed"
