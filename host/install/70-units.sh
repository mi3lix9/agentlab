#!/bin/bash
# The host's units, rendered with this install's paths: the programs run from agentctl's current release on its Bun.
# The janitor, backups and updates are schedules of the host queue (the watcher), so their old timers go.
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
src=${AGENTLAB_REPO}/host/systemd
units=(agentlab.slice agentlab-disks.service agentlab-queue.service agentlab-throttle.service agentlab-watch.service
  agentlab-firewall.service)
# private names run cloudflared as a container in the core stack instead
[ "${AGENTLAB_INGRESS}" = cloudflared ] && [ "${AGENTLAB_CF_NETWORK:-}" != private ] && units+=(cloudflared.service)
any="" tunnel=""
# agentlab-disks' script, outside the pool it mounts
disks=/usr/local/lib/agentlab/agentlab-disks
if ! cmp -s "${AGENTLAB_REPO}/host/bin/agentlab-disks" "${disks}"; then
  if [ -n "${AGENTLAB_DRY:-}" ]; then
    echo "would write ${disks}"
  else
    install -D -m 0755 "${AGENTLAB_REPO}/host/bin/agentlab-disks" "${disks}"
    changed "${disks}"
  fi
fi
for u in "${units[@]}"; do
  new=$(sed -e "s|@REPO@|${AGENTLAB_REPO}|g" -e "s|@DATA@|${AGENTLAB_DATA}|g" -e "s|@CONFIG@|${AGENTLAB_CONFIG}|g" \
    -e "s|@CHECKOUT@|${AGENTLAB_CHECKOUT}|g" -e "s|@BUN@|${AGENTLAB_BUN}|g" -e "s|@RELEASE@|${AGENTLAB_RELEASE}|g" \
    -e "s|@VALKEY@|${AGENTLAB_VALKEY}|g" \
    -e "s|@CLUSTER@|${AGENTLAB_DATA}/rendered/cluster.json|g" -e "s|@MEMORY_HIGH@|${AGENTLAB_MEMORY_HIGH}|g" \
    -e "s|@MEMORY_MAX@|${AGENTLAB_MEMORY_MAX}|g" -e "s|@TUNNEL_PROTOCOL@|${AGENTLAB_TUNNEL_PROTOCOL:-http2}|g" \
    "${src}/${u}")
  if [ "${new}" != "$(cat "/etc/systemd/system/${u}" 2>/dev/null)" ]; then
    # AGENTLAB_DRY: only say what differs (apply --dry-run)
    if [ -n "${AGENTLAB_DRY:-}" ]; then
      echo "would write /etc/systemd/system/${u} and restart the agentlab services"
      diff -u "/etc/systemd/system/${u}" <(printf '%s\n' "${new}") | sed -n '3,$s/^/    /p' || true
      continue
    fi
    printf '%s\n' "${new}" > "/etc/systemd/system/${u}"
    changed "${u}"
    any=1
    if [ "${u}" = cloudflared.service ]; then tunnel=1; fi
  fi
done
[ -n "${AGENTLAB_DRY:-}" ] && exit 0
# The Python version's timers and their units. A unit still running (the update that is installing this) keeps
# running to its end: only its timer is stopped, and its file goes.
for u in agentlab-janitor agentlab-backup agentlab-update; do
  [ -e "/etc/systemd/system/${u}.timer" ] || [ -e "/etc/systemd/system/${u}.service" ] || continue
  systemctl disable -q --now "${u}.timer" 2>/dev/null || true
  rm -f "/etc/systemd/system/${u}.timer" "/etc/systemd/system/${u}.service"
  changed "${u}.timer removed (a schedule of the host queue now)"
  any=1
done
[ -n "${any}" ] && systemctl daemon-reload
# a running tunnel picks up a new [cloudflare] protocol only on restart
[ -n "${tunnel}" ] && systemctl try-restart cloudflared
systemctl start agentlab.slice
for u in agentlab-disks.service agentlab-queue.service agentlab-throttle.service agentlab-watch.service; do
  systemctl enable -q "${u}"
  if [ -n "${any}" ] || ! systemctl is-active -q "${u}"; then systemctl restart "${u}"; fi
done
ok "agentlab units enabled"
