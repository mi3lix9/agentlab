# shellcheck shell=bash
# shellcheck disable=SC2016  # the installers run in a child bash (attempt ... bash -c), which expands them
# Home-volume CLI installers, sourced by the entrypoint (missing only) and agent-worker's updates (everything).

# Global CLIs installed and kept on latest with Bun (in ~/.bun, bins in ~/.bun/bin), and the commands they provide.
BUN_TOOLS=(@openai/codex@latest @playwright/mcp@latest mcp-remote@latest eas-cli@latest @karpeleslab/teamclaude@latest)
BUN_COMMANDS=(codex playwright-mcp mcp-remote eas teamclaude)
BUN_BIN="${HOME}/.bun/bin"
# Bun tools the image no longer ships, removed from homes that have them (Cyrus: Docket replaced it).
RETIRED_BUN_PACKAGES=(cyrus-ai)
RETIRED_BUN_COMMANDS=(cyrus)
# Their npm copies from before Bun, removed once the Bun ones are in.
OLD_NPM_PACKAGES=(@openai/codex cyrus-ai @playwright/mcp mcp-remote eas-cli @karpeleslab/teamclaude)
OLD_NPM_COMMANDS=(codex cyrus playwright-mcp mcp-remote mcp-remote-client eas teamclaude teamrouter)

log() { echo "[tools $(date +%T)] $*"; }

# Via $CURL_HOME/.curlrc these limits also cover curl inside vendor install scripts, so no download hangs (#18).
CURL_HOME_DIR="${HOME}/.cache/agentlab/curl"

write_curlrc() {
  mkdir -p "${CURL_HOME_DIR}"
  printf '%s\n' 'connect-timeout = 20' 'retry = 5' 'retry-all-errors' 'speed-limit = 1024' 'speed-time = 60' \
    >"${CURL_HOME_DIR}/.curlrc"
}

# attempt NAME SECONDS COMMAND...: up to three tries, each cut off after SECONDS.
attempt() {
  local name=$1 limit=$2 try rc
  shift 2
  for try in 1 2 3; do
    CURL_HOME="${CURL_HOME_DIR}" timeout --kill-after=10 "${limit}" "$@"
    rc=$?
    [ "${rc}" -eq 0 ] && return 0
    log "${name}: attempt ${try} failed (exit ${rc}$([ "${rc}" -eq 124 ] && echo ', stalled past its time limit'))"
    [ "${try}" -lt 3 ] && sleep "$((try * ${ATTEMPT_BACKOFF_S:-15}))"
  done
  return 1
}

# Each installer takes an optional version (agent-worker's updater picks one a week old); without it, the latest.
install_t3() {
  attempt "T3 Code install" 600 bash -c \
    'set -o pipefail; curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION="${0}" sh >"${HOME}/logs/t3-install.log" 2>&1' \
    "${1:-}" || { log "T3 Code install FAILED"; return 1; }
}

# install_herdr [VERSION SHA256]: a version is its release binary, checked against the checksum GitHub lists for it.
install_herdr() {
  if [ -z "${1:-}" ]; then
    attempt "herdr install" 600 bash -c 'set -o pipefail; curl -fsSL https://herdr.dev/install.sh | sh >"${HOME}/logs/herdr-install.log" 2>&1' \
      || { log "herdr install FAILED"; return 1; }
    return 0
  fi
  local url tmp
  url="https://github.com/herdrdev/herdr/releases/download/v${1}/herdr-linux-$(uname -m)"
  tmp=$(mktemp)
  if ! attempt "herdr download" 600 curl -fsSL -o "${tmp}" "${url}" \
    || ! echo "${2:-missing}  ${tmp}" | sha256sum -c --quiet - \
    || ! install -D -m 755 "${tmp}" "${HOME}/.local/bin/herdr"; then
    rm -f "${tmp}"
    log "herdr ${1} install FAILED"
    return 1
  fi
  rm -f "${tmp}"
}

install_bun() {
  attempt "Bun install" 600 bash -c 'set -o pipefail; curl -fsSL https://bun.sh/install | bash -s ${0} >"${HOME}/logs/bun-install.log" 2>&1' \
    "${1:+bun-v${1}}" || { log "Bun install FAILED"; return 1; }
}

# install_claude [VERSION]: Claude Code's native build; its own `install` moves an existing one to VERSION.
install_claude() {
  if command -v claude >/dev/null; then
    attempt "Claude Code install" 900 bash -c 'claude install "${0}" >"${HOME}/logs/claude-update.log" 2>&1' "${1:-latest}" \
      || { log "Claude Code install FAILED"; return 1; }
    return 0
  fi
  attempt "Claude Code install" 900 bash -c 'set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash -s ${0}' "${1:-}" \
    || { log "Claude Code install FAILED"; return 1; }
}

# bun_tools VERB: install every Bun tool at its latest (a fresh home). bun_tool PACKAGE@VERSION: one of them at a
# version. Their install scripts are trusted, as npm would run them: we picked these packages.
bun_tools() {
  attempt "bun ${1}" 1200 bash -c '
    "${0}" add -g "$@" >"${HOME}/logs/bun-tools.log" 2>&1 || exit
    "${0}" pm -g trust --all >>"${HOME}/logs/bun-tools.log" 2>&1 || true' "${BUN_BIN}/bun" "${BUN_TOOLS[@]}" \
    || log "bun ${1} failed (see ~/logs/bun-tools.log)"
}

bun_tool() {
  attempt "bun add ${1}" 1200 bash -c '
    "${0}" add -g "${1}" >>"${HOME}/logs/bun-tools.log" 2>&1 || exit
    "${0}" pm -g trust --all >>"${HOME}/logs/bun-tools.log" 2>&1 || true' "${BUN_BIN}/bun" "${1}" \
    || { log "bun add ${1} failed (see ~/logs/bun-tools.log)"; return 1; }
}

missing_bun_tools() {
  local cmd
  for cmd in "${BUN_COMMANDS[@]}"; do [ -x "${BUN_BIN}/${cmd}" ] || return 0; done
  return 1
}

drop_retired_bun_tools() {
  local i
  for i in "${!RETIRED_BUN_COMMANDS[@]}"; do
    [ -e "${BUN_BIN}/${RETIRED_BUN_COMMANDS[$i]}" ] || continue
    "${BUN_BIN}/bun" remove -g "${RETIRED_BUN_PACKAGES[$i]}" >>"${HOME}/logs/bun-tools.log" 2>&1 \
      || log "could not remove ${RETIRED_BUN_PACKAGES[$i]}"
  done
  return 0
}

drop_old_npm_copies() {
  local root="${HOME}/.npm-global" pkg cmd
  for pkg in "${OLD_NPM_PACKAGES[@]}"; do [ -d "${root}/lib/node_modules/${pkg}" ] && rm -rf "${root}/lib/node_modules/${pkg}"; done
  for cmd in "${OLD_NPM_COMMANDS[@]}"; do [ -L "${root}/bin/${cmd}" ] && rm -f "${root}/bin/${cmd}"; done
  return 0
}

# Coolify briefly attaches its own network (#18): wait until AGENTLAB_WAIT_NETWORK is our only address.
container_addresses() { ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | sort; }

wait_for_final_network() {
  local want=${AGENTLAB_WAIT_NETWORK:-} limit=${NETWORK_WAIT_S:-300} waited=0 addrs
  [ -n "${want}" ] || return 0
  while :; do
    addrs=$(container_addresses)
    if [ "${addrs}" = "${want}" ]; then
      [ "${waited}" -gt 0 ] && log "network settled after ${waited}s"
      return 0
    fi
    if [ "${waited}" -ge "${limit}" ]; then
      log "still on more than its own network after ${limit}s (${addrs//$'\n'/ }); starting anyway"
      return 0
    fi
    [ "${waited}" -eq 0 ] && log "waiting until this container is on its own network only (${want})"
    sleep 2
    waited=$((waited + 2))
  done
}

install_missing_tools() {
  write_curlrc
  if ! command -v claude >/dev/null; then
    log "installing Claude Code"
    install_claude ""
  fi
  [ -x "${BUN_BIN}/bun" ] || install_bun ""
  if missing_bun_tools; then
    log "installing Codex, Playwright MCP, mcp-remote, EAS CLI, TeamClaude"
    bun_tools install
  fi
  missing_bun_tools || drop_old_npm_copies
  drop_retired_bun_tools
  command -v t3 >/dev/null || install_t3 ""
  command -v herdr >/dev/null || install_herdr ""
  if [[ ! -x /home/linuxbrew/.linuxbrew/bin/brew && -w /home/linuxbrew ]]; then
    log "installing Homebrew in the background"
    (CURL_HOME="${CURL_HOME_DIR}" NONINTERACTIVE=1 bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" \
      >"${HOME}/logs/brew-install.log" 2>&1 && echo "[done]" >>"${HOME}/logs/brew-install.log") &
  fi
}

# Before agent-worker's updater moves each tool to its version (apps/backend/src/features/toolbox/utils/tools.ts): what the image no longer
# ships goes. A running T3 keeps its version until the updater restarts it.
tidy_tools() {
  missing_bun_tools || drop_old_npm_copies
  drop_retired_bun_tools
}
