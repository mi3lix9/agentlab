#!/bin/bash
# netbird ingress: the edge listens on this machine's NetBird address, so the machine must be a connected NetBird peer.
# Installs the client and signs the machine in (a setup key if one is saved, else a login link to open); who may reach
# it is the NetBird access policy's, and who a request is, the gate asks NetBird's API (agentctl doctor checks both).
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
[ "${AGENTLAB_INGRESS}" = netbird ] || { ok "ingress is ${AGENTLAB_INGRESS}: NetBird not needed"; exit 0; }
# On WSL use Windows' NetBird client (mirrored networking reaches WSL's loopback).
nb=netbird
windows="/mnt/c/Program Files/NetBird/netbird.exe"
if ! have netbird && grep -qi microsoft /proc/version && [ -x "${windows}" ]; then nb=${windows}; fi
if [ "${nb}" = netbird ] && ! have netbird; then
  # NetBird's signed apt repository (what its install script sets up), not the script piped to a shell
  apt_repo netbird https://pkgs.netbird.io/debian/public.key https://pkgs.netbird.io/debian stable main
  apt_install netbird
fi
# the client talks to the management service itself; the REST API is the same address plus /api when self-hosted
server=${AGENTLAB_NETBIRD_URL%/}
server=${server%/api}
connected() { "${nb}" status --json 2>/dev/null | jq -e '.management.connected == true' >/dev/null; }
if ! connected; then
  [ "${nb}" = netbird ] || manual "sign in to NetBird for Windows, then run agentctl install again"
  key="${AGENTLAB_DATA}/secrets/netbird-setup-key"
  if [ -s "${key}" ]; then
    netbird up --management-url "${server}" --setup-key-file "${key}" >/dev/null
    changed "signed this machine in to NetBird with the saved setup key"
  else
    # `netbird up` waits for the login; it carries on in the daemon after the timeout kills it
    url=$(timeout 20 netbird up --management-url "${server}" 2>&1 | grep -oE 'https://[^[:space:]]+' | grep -v '^https://netbird.io' | head -1 || true)
    manual "sign this machine in to NetBird: open ${url:-the link from 'sudo netbird up'} (or save a setup key: agentctl secret set netbird-setup-key), then run agentctl install again"
  fi
fi
ok "NetBird connected; the NetBird access policy decides who reaches this machine"
