#!/bin/bash
# tailscale ingress: `tailscale serve` adds Tailscale-User-Login, which the gate trusts. 443 -> agents, hub_port -> hub,
# and the T3 desktop's frontend (AGENTLAB_SERVE_EXTRA: <https port>=<target> ...; with published ports, the hub's too).
# Always `serve`, tailnet only: never Funnel.
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
[ "${AGENTLAB_INGRESS}" = tailscale ] || AGENTLAB_SERVE=
[ -n "${AGENTLAB_SERVE}" ] || [ -n "${AGENTLAB_SERVE_EXTRA}" ] ||
  { ok "ingress is ${AGENTLAB_INGRESS}, or everything is on published ports: tailscale serve not used"; exit 0; }
# On WSL use Windows' Tailscale CLI (mirrored networking reaches WSL's loopback).
ts=tailscale
windows="/mnt/c/Program Files/Tailscale/tailscale.exe"
if ! have tailscale && grep -qi microsoft /proc/version && [ -x "${windows}" ]; then ts=${windows}; fi
if [ "${ts}" = tailscale ] && ! have tailscale; then
  # Tailscale's signed apt repository (what its install script sets up), not the script piped to a shell
  # shellcheck disable=SC1091
  . /etc/os-release
  apt_repo tailscale "https://pkgs.tailscale.com/stable/${ID}/${VERSION_CODENAME}.noarmor.gpg" \
    "https://pkgs.tailscale.com/stable/${ID}" "${VERSION_CODENAME}" main
  apt_install tailscale tailscale-archive-keyring
  systemctl enable --now tailscaled 2>/dev/null || true
fi
running() { "${ts}" status --json 2>/dev/null | jq -e '.BackendState == "Running"' >/dev/null; }
if ! running; then
  [ "${ts}" = tailscale ] || manual "sign in to Tailscale for Windows, then run agentctl install again"
  key="${AGENTLAB_DATA}/secrets/tailscale-authkey"
  if [ -s "${key}" ]; then
    tailscale up --auth-key="file:${key}" >/dev/null
    changed "signed this machine in to the tailnet with the saved auth key"
  else
    # `tailscale up` blocks; the sign-in carries on in tailscaled after the timeout kills it
    url=$(timeout 20 tailscale up 2>&1 | grep -oE 'https://login\.tailscale\.com/[^[:space:]]+' | head -1 || true)
    manual "sign this machine in to your tailnet: open ${url:-the link from 'sudo tailscale up'} (or save an auth key: agentctl secret set tailscale-authkey), then run agentctl install again"
  fi
fi
"${ts}" status --json | jq -e '(.CertDomains // []) | length > 0' >/dev/null ||
  manual "turn on MagicDNS and HTTPS Certificates in the Tailscale admin console (DNS page: https://login.tailscale.com/admin/dns), then run agentctl install again"
status=$("${ts}" serve status --json 2>/dev/null || echo '{}')
if [ -n "${AGENTLAB_SERVE}" ]; then
  if ! grep -q '127.0.0.1:8088' <<< "${status}"; then
    "${ts}" serve --bg --https=443 http://127.0.0.1:8088 >/dev/null
    changed "tailscale serve: 443 -> edge (agents)"
  fi
  if ! grep -q '127.0.0.1:8090' <<< "${status}"; then
    "${ts}" serve --bg "--https=${AGENTLAB_HUB_PORT}" http://127.0.0.1:8090 >/dev/null
    changed "tailscale serve: ${AGENTLAB_HUB_PORT} -> edge (hub)"
  fi
fi
# shellcheck disable=SC2086 # a list of <port>=<target> words
for serve in ${AGENTLAB_SERVE_EXTRA}; do
  https=${serve%%=*}
  target=${serve#*=}
  if ! grep -q "${target#http://}" <<< "${status}"; then
    "${ts}" serve --bg "--https=${https}" "${target}" >/dev/null
    changed "tailscale serve: ${https} -> ${target}"
  fi
done
ok "tailscale serve in place; the tailnet's access controls decide who reaches this machine"
