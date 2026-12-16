#!/bin/bash
# Check, build and click through the hub's web app, all in pinned containers (only Docker is needed on the machine).
# The backend (apps/backend) is checked with the rest of the TypeScript workspace (scripts/check.sh ts); the web
# app's tests are tests/web (by feature: unit with Vitest, e2e with Playwright) and tests/ui.
# Usage: apps/web/test.sh <command>
#   check            web app: types, lint, format, unit tests, production build (FIX=1: autofix first)
#   build [tag]      build agentlab/hub:<tag> and agentlab/docket:<tag> (default: test-<this checkout>, so checkouts
#                    side by side never run on each other's builds) and the release folder they run from
#                    (scripts/ci/release.sh; RELEASE=<folder> to use another); check it first with `check`
#   clean [tag]      remove the images and release folder `build` made (default: this checkout's; `instance stop`
#                    does it too)
#   instance start|stop   a throwaway hub on 127.0.0.1:7189 over the example data (tests/backend/support/hub/instance.ts),
#                    with fake agents and host, a real seeded Docket of its own (tests/backend/support/docket/instance.ts, on
#                    7239), sign-in off and no phone pushes
#                    (HUBS=<n>: n of them, on 7189 and up; SLOT=<k>: a separate set, on 7189+100k)
#   e2e [url,...] [spec ...]   Playwright click-through, a worker per hub (default: the throwaway hubs and every
#                    spec; SHOTS=<dir> saves screenshots; RESULTS=<dir> keeps each failure's page and screenshot)
#   browser          build, start throwaway hubs in a free slot, e2e, stop them (when `check` already ran, e.g. in
#                    scripts/check.sh); runs side by side with others (HUBS=<n>, default 6)
#   all              check, then browser
#   reap             remove what browser runs that are no longer alive left (every browser run does it first)
set -uo pipefail
REPO=$(cd "$(dirname "$0")/../.." && pwd)
TAG=agentlab/hub
# this checkout's own tag for `build` and `instance`: another worktree's build never takes its place
TEST_TAG=test-$(printf '%s' "${REPO}" | cksum | cut -d' ' -f1)
SLOT=${SLOT:-0}
TEST_PORT=$((7189 + 100 * SLOT))   # hub i answers on TEST_PORT+i
NAME=agentlab-hub-test-${SLOT}
BUN=oven/bun:$(cat "${REPO}/.bun-version")   # the Bun every target runs (glibc, as the Playwright image needs)
PLAYWRIGHT=mcr.microsoft.com/playwright:v1.64.1-noble
DOCKET_TAG=agentlab/docket
DOCKET_OFFSET=50   # hub i's own Docket answers on TEST_PORT+DOCKET_OFFSET+i
# an array that may be empty expands as ${a[@]+"${a[@]}"}: under `set -u`, bash 3.2 (macOS) calls an empty one unbound
POOL=()  # on an agentlab host the containers share the agents' memory pool (builds run in BuildKit, outside it),
# each capped with no swap (scripts/check.sh sets CHECK_MEMORY outside CI): a check never takes the serving host
[ -d /sys/fs/cgroup/agentlab.slice ] &&
  POOL=(--cgroup-parent=agentlab.slice --memory "${CHECK_MEMORY:-6g}" --memory-swap "${CHECK_MEMORY:-6g}")

OWNER_LABEL=()  # set by a browser run: names the run that owns what it starts, so a later run can reap it once dead
OWNER_KEY=agentlab.check.owner

die() { echo "error: $*" >&2; exit 1; }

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

cmd_check() {
  # Bun installs the web app and the root's tools from the one bun.lock (frozen: FIX fixes code, never moves
  # dependencies) into a volume of their own, and runs every tool.
  cache_volume agentlab-web-check-modules
  docker run ${POOL[@]+"${POOL[@]}"} --label agentlab.check=1 --rm -e FIX="${FIX:-}" -v "${REPO}:/repo" \
    -v agentlab-web-check-modules:/repo/node_modules -w /repo "${BUN}" sh -c '
    set -eo pipefail
    bun install --frozen-lockfile --silent --filter agentlab --filter @agentlab/web
    if [ -n "$FIX" ]; then
      bun run lint:web --fix >/dev/null || true
      bun fmt --no-script apps/web packages/ui tests >/dev/null
    fi
    bun run typecheck:web
    bun run lint:web
    bun fmt --no-script --check apps/web packages/ui tests
    cd apps/web
    bun --bun vitest run --reporter=dot
    bun --bun vite build --logLevel warn
    rm -rf dist
    echo "web app: types, lint, format, tests, build ok; browser tests: types ok"'
  local rc=$?
  rmdir "${REPO}/node_modules" 2>/dev/null || true   # the empty mount point Docker leaves for the volume
  return "${rc}"
}

# The release folder of a tag's build: the images hold only the runtime, the code is mounted from here.
release_dir() { echo "${RELEASE:-${TMPDIR:-/tmp}/agentlab-release-${1}}"; }

# shellcheck disable=SC2120  # the tag is optional: `all` builds the default one
cmd_build() {
  local tag=${1:-${TEST_TAG}}
  docker build -q --label agentlab.check=1 -f "${REPO}/apps/backend/docker/hub.Dockerfile" -t "${TAG}:${tag}" "${REPO}" >/dev/null || return 1
  docker build -q --label agentlab.check=1 -f "${REPO}/apps/backend/docker/docket.Dockerfile" -t "${DOCKET_TAG}:${tag}" "${REPO}" >/dev/null || return 1
  rm -rf "$(release_dir "${tag}")"
  "${REPO}/scripts/ci/release.sh" "$(release_dir "${tag}")" || return 1
  docker images "${TAG}:${tag}" --format '{{.Repository}}:{{.Tag}} {{.Size}}'
}

# Removes the images and release folder `build` made; an image a running container still uses stays until it stops.
cmd_clean() {
  local tag=${1:-${TEST_TAG}}
  docker rmi "${TAG}:${tag}" "${DOCKET_TAG}:${tag}" >/dev/null 2>&1 || true
  [ -n "${RELEASE:-}" ] || rm -rf "$(release_dir "${tag}")"
  echo "removed ${TAG}:${tag} and ${DOCKET_TAG}:${tag}"
}

# "<host>:<pid>:<start time>": the start time tells a run from a later process that got its pid.
run_owner() {
  local start
  start=$(sed 's/^.*) //' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f20)
  echo "$(hostname):$1:${start}"
}

# Removes what browser runs that are no longer alive left: their containers, then their image tags. Only runs of this
# host are judged (another host's pids mean nothing here), and a run still alive is never touched.
reap_dead() {
  local owner host pid start dead=() own
  while read -r owner; do
    [ -n "${owner}" ] || continue
    IFS=: read -r host pid start <<<"${owner}"
    [ "${host}" = "$(hostname)" ] || continue
    [ "$(run_owner "${pid}")" = "${owner}" ] && continue
    dead+=("${owner}")
  done < <({
    docker ps -a --filter "label=${OWNER_KEY}" --format "{{.Label \"${OWNER_KEY}\"}}"
    docker images --filter "label=${OWNER_KEY}" --format "{{.Label \"${OWNER_KEY}\"}}"
  } 2>/dev/null | sort -u)
  for own in ${dead[@]+"${dead[@]}"}; do
    docker ps -aq --filter "label=${OWNER_KEY}=${own}" | xargs -r docker rm -f >/dev/null 2>&1
    docker images --filter "label=${OWNER_KEY}=${own}" --format '{{.Repository}}:{{.Tag}}' | xargs -r docker rmi >/dev/null 2>&1
    echo "reaped the leftovers of a dead run (${own})" >&2
  done
  return 0
}

# Waits for a throwaway container to answer on its URL; says why when it does not.
wait_up() {
  local name=$1 url=$2
  for _ in $(seq 60); do
    curl -sf --max-time 2 -o /dev/null "${url}" && return 0
    [ "$(docker inspect -f '{{.State.Running}}' "${name}" 2>/dev/null)" = true ] || break   # it exited
    sleep 0.5
  done
  echo "error: ${name} is not answering; its last log lines:" >&2
  docker logs --tail 30 "${name}" >&2
  return 1
}

# Every hub of this slot, however many the last start made.
instance_rm() { docker ps -aq --filter "name=^${NAME}-" | xargs -r docker rm -f >/dev/null 2>&1; }

cmd_instance() {
  local image=${IMAGE:-${TAG}:${TEST_TAG}} docket_image=${DOCKET_IMAGE:-${DOCKET_TAG}:${TEST_TAG}} i
  local release
  release=$(release_dir "${TEST_TAG}")
  case "${1:-}" in
    start)
      [ -f "${release}/.layout" ] || die "no release folder at ${release}: run \`test.sh build\` first, or set RELEASE"
      instance_rm
      # the release's own hub, web app and Docket with the test helpers beside their code (mounted read-only into the
      # runtime images); each keeps its data inside. No health check: the images' probes ask port 8080, these answer
      # on their own ports (wait_up checks them)
      for i in $(seq 0 $((${HUBS:-1} - 1))); do
        local docket_port=$((TEST_PORT + DOCKET_OFFSET + i))
        docker run ${POOL[@]+"${POOL[@]}"} --label agentlab.check=1 ${OWNER_LABEL[@]+"${OWNER_LABEL[@]}"} --no-healthcheck -d --name "${NAME}-docket-${i}" --network host -e DOCKET_PORT="${docket_port}" \
          -v "${release}:/app:ro" -w /app "${docket_image}" bun tests/backend/support/docket/instance.ts >/dev/null &
        docker run ${POOL[@]+"${POOL[@]}"} --label agentlab.check=1 ${OWNER_LABEL[@]+"${OWNER_LABEL[@]}"} --no-healthcheck -d --name "${NAME}-${i}" --network host -e HUB_PORT=$((TEST_PORT + i)) \
          -e HUB_DOCKET_URL="http://127.0.0.1:${docket_port}" \
          -v "${release}:/app:ro" -w /app "${image}" bun tests/backend/support/hub/instance.ts /tmp/hub >/dev/null &
      done
      wait
      for i in $(seq 0 $((${HUBS:-1} - 1))); do
        wait_up "${NAME}-docket-${i}" "http://127.0.0.1:$((TEST_PORT + DOCKET_OFFSET + i))/healthz" || return 1
        wait_up "${NAME}-${i}" "http://127.0.0.1:$((TEST_PORT + i))/health" || return 1
      done
      echo "throwaway hubs on http://127.0.0.1:${TEST_PORT} to $((TEST_PORT + ${HUBS:-1} - 1))" ;;
    stop)
      instance_rm
      # the end of a run on `build`'s images: they go too (an image another slot still runs stays)
      [ -n "${IMAGE:-}${DOCKET_IMAGE:-}" ] || cmd_clean "${TEST_TAG}" >/dev/null
      echo stopped ;;
    *) die "usage: test.sh instance start|stop" ;;
  esac
}

# shellcheck disable=SC2120  # the URL is optional: `all` tests the throwaway hub
cmd_e2e() {
  local base=${1:-} rc i
  [ -n "${base}" ] || for i in $(seq 0 $((${HUBS:-1} - 1))); do base+=${base:+,}http://127.0.0.1:$((TEST_PORT + i)); done
  local specs=("${@:2}")
  # Playwright needs its own image (browsers and their libraries) and runs on Node; Bun installs its packages
  # once per Bun version, and never over a copy another run is executing
  local bin=agentlab-hub-bun-${BUN##*:}
  cache_volume "${bin}"
  docker run ${POOL[@]+"${POOL[@]}"} --label agentlab.check=1 --rm -v "${bin}:/out" "${BUN}" \
    sh -c '[ -x /out/bun ] || { cp /usr/local/bin/bun /out/bun.$$ && mv /out/bun.$$ /out/bun; }'
  # E2E_MODULES=host: the root's node_modules are installed already (CI restores them), else the root's tools (Playwright
  # among them) go into a volume of their own
  local modules=(-v agentlab-web-e2e-modules:/repo/node_modules)
  local install='/opt/bun/bun install --frozen-lockfile --silent --filter agentlab &&'
  [ "${E2E_MODULES:-}" = host ] && modules=() install=''
  [ "${#modules[@]}" -eq 0 ] || cache_volume agentlab-web-e2e-modules
  # SHARD=i/n: Playwright's own shard; TEST_LIST=<file in tests/web/>: only the tests it lists (CI deals them by time);
  # REPORT=<file in tests/web/>: also a JSON report there (CI keeps main's times from it)
  local only="${SHARD:+--shard=${SHARD}} ${TEST_LIST:+--test-list=/repo/tests/web/${TEST_LIST}} ${REPORT:+--reporter=list,json}"
  docker run ${POOL[@]+"${POOL[@]}"} --label agentlab.check=1 --rm --network host --ipc host -e BASE_URL="${base}" -e SHOTS="${SHOTS:+/shots}" \
    -e PLAYWRIGHT_JSON_OUTPUT_NAME="${REPORT:+/repo/tests/web/${REPORT}}" -v "${bin}:/opt/bun:ro" -v "${REPO}:/repo" ${modules[@]+"${modules[@]}"} \
    ${SHOTS:+-v "${SHOTS}:/shots"} ${RESULTS:+-v "${RESULTS}:/tmp/test-results"} -w /repo "${PLAYWRIGHT}" \
    sh -c "${install} cd tests/web && /repo/node_modules/.bin/playwright test ${only} \"\$@\"" _ ${specs[@]+"${specs[@]}"}
  rc=$?
  [ "${#modules[@]}" -eq 0 ] || rmdir "${REPO}/node_modules" 2>/dev/null || true
  return "${rc}"
}

cmd_browser() {
  local rc
  # images tagged for this run alone and a slot of its own (claimed by a container name, which Docker hands out once),
  # so runs side by side never share a tag, a port or data; however the run ends (a failed build, an interrupt), its
  # containers and then its image tags go
  # IMAGE and DOCKET_IMAGE given: built already (CI builds them from its layer cache), left as they are
  OWN=() CLAIMED='' OWN_RELEASE=''
  trap browser_done EXIT
  trap 'exit 130' INT TERM HUP
  OWNER_LABEL=(--label "${OWNER_KEY}=$(run_owner $$)")
  reap_dead   # a run killed past its traps (SIGKILL, a timeout's kill) left its containers; they go before this one starts
  local run_tag=run-$$-${RANDOM}
  if [ -z "${IMAGE:-}" ]; then
    IMAGE=${TAG}:${run_tag} OWN+=("${IMAGE}")
    docker build -q --label agentlab.check=1 ${OWNER_LABEL[@]+"${OWNER_LABEL[@]}"} -f "${REPO}/apps/backend/docker/hub.Dockerfile" -t "${IMAGE}" "${REPO}" >/dev/null || die "build failed"
  fi
  if [ -z "${DOCKET_IMAGE:-}" ]; then
    DOCKET_IMAGE=${DOCKET_TAG}:${run_tag} OWN+=("${DOCKET_IMAGE}")
    docker build -q --label agentlab.check=1 ${OWNER_LABEL[@]+"${OWNER_LABEL[@]}"} -f "${REPO}/apps/backend/docker/docket.Dockerfile" -t "${DOCKET_IMAGE}" "${REPO}" >/dev/null || die "Docket's build failed"
  fi
  # RELEASE given: the release folder is built already (CI builds it beside the images), left as it is
  if [ -z "${RELEASE:-}" ]; then
    RELEASE=$(release_dir "${run_tag}") OWN_RELEASE=${RELEASE}
    "${REPO}/scripts/ci/release.sh" "${RELEASE}" || die "the release folder's build failed"
  fi
  local claimed='' listening
  HUBS=${HUBS:-6}
  listening=$(ss -Hltn | awk '{print $4}' | sed 's/.*://')
  for SLOT in $(seq 1 30); do
    # a slot whose ports something else listens on is skipped
    grep -qxF "${listening}" < <(seq $((7189 + 100 * SLOT)) $((7189 + 100 * SLOT + HUBS - 1))) && continue
    docker create ${POOL[@]+"${POOL[@]}"} --label agentlab.check=1 ${OWNER_LABEL[@]+"${OWNER_LABEL[@]}"} --name "agentlab-hub-test-${SLOT}" "${IMAGE}" true >/dev/null 2>&1 && { claimed=1; break; }
  done
  [ -n "${claimed}" ] || die "no free slot: docker ps -a --filter label=agentlab.check=1"
  TEST_PORT=$((7189 + 100 * SLOT)) NAME=agentlab-hub-test-${SLOT} CLAIMED=1
  if cmd_instance start; then cmd_e2e "" "$@"; rc=$?; else echo "error: the throwaway hubs did not start" >&2; rc=1; fi
  return "${rc}"
}

# The end of a browser run: its slot's containers, then the image tags it made.
browser_done() {
  trap '' INT TERM HUP   # a second interrupt never cuts the clean-up short
  if [ -n "${CLAIMED}" ]; then
    cmd_instance stop >/dev/null
    docker rm -f "${NAME}" >/dev/null 2>&1
  fi
  [ "${#OWN[@]}" -eq 0 ] || docker rmi "${OWN[@]}" >/dev/null 2>&1 || true
  [ -z "${OWN_RELEASE:-}" ] || rm -rf "${OWN_RELEASE}"
}

cmd_all() {
  cmd_check || die "check failed"
  cmd_browser "$@"
}

cmd_reap() { reap_dead; }

cmd=${1:-}; shift || true
cmd=cmd_${cmd//-/_}
declare -F "${cmd}" >/dev/null || { sed -n '4,18p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
"${cmd}" "$@"
