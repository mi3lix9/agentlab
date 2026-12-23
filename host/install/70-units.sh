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
# the throttle hides /home and /root, so a data folder under them keeps them readable (its own folders stay writable)
protect_home=yes
case "${AGENTLAB_DATA}" in /home | /home/* | /root | /root/*) protect_home=read-only ;; esac
# where the units go, and agentlab-disks' script, outside the pool it mounts (the tests name folders of their own)
etc=${AGENTLAB_UNITS_DIR:-/etc/systemd/system}
disks=${AGENTLAB_DISKS_SCRIPT:-/usr/local/lib/agentlab/agentlab-disks}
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
    -e "s|@VALKEY@|${AGENTLAB_VALKEY}|g" -e "s|@PROTECT_HOME@|${protect_home}|g" \
    -e "s|@CLUSTER@|${AGENTLAB_DATA}/rendered/cluster.json|g" -e "s|@MEMORY_HIGH@|${AGENTLAB_MEMORY_HIGH}|g" \
    -e "s|@MEMORY_MAX@|${AGENTLAB_MEMORY_MAX}|g" -e "s|@MEMORY_SWAP@|${AGENTLAB_MEMORY_SWAP}|g" \
    -e "s|@TUNNEL_PROTOCOL@|${AGENTLAB_TUNNEL_PROTOCOL:-http2}|g" \
    "${src}/${u}")
  if [ "${new}" != "$(cat "${etc}/${u}" 2>/dev/null)" ]; then
    # AGENTLAB_DRY: only say what differs (apply --dry-run)
    if [ -n "${AGENTLAB_DRY:-}" ]; then
      echo "would write ${etc}/${u} and restart the agentlab services"
      diff -u "${etc}/${u}" <(printf '%s\n' "${new}") | sed -n '3,$s/^/    /p' || true
      continue
    fi
    printf '%s\n' "${new}" > "${etc}/${u}"
    changed "${u}"
    any=1
    if [ "${u}" = cloudflared.service ]; then tunnel=1; fi
  fi
done
[ -n "${AGENTLAB_DRY:-}" ] && exit 0
# the throttle's sandbox binds these two at its start; the learned peaks' folder is otherwise made on its first write
mkdir -p "${AGENTLAB_DATA}/hub/watch" "${AGENTLAB_DATA}/hub/throttle"
# The Python version's timers and their units. A unit still running (the update that is installing this) keeps
# running to its end: only its timer is stopped, and its file goes.
for u in agentlab-janitor agentlab-backup agentlab-update; do
  [ -e "${etc}/${u}.timer" ] || [ -e "${etc}/${u}.service" ] || continue
  systemctl disable -q --now "${u}.timer" 2>/dev/null || true
  rm -f "${etc}/${u}.timer" "${etc}/${u}.service"
  changed "${u}.timer removed (a schedule of the host queue now)"
  any=1
done
[ -n "${any}" ] && systemctl daemon-reload
# a running tunnel picks up a new [cloudflare] protocol only on restart
[ -n "${tunnel}" ] && systemctl try-restart cloudflared
systemctl start agentlab.slice
host_units=(agentlab-disks.service agentlab-queue.service agentlab-throttle.service agentlab-watch.service)
down=()
for u in "${host_units[@]}"; do
  systemctl enable -q "${u}"
  if [ -n "${any}" ] || ! systemctl is-active -q "${u}"; then systemctl restart "${u}" || down+=("${u}"); fi
done
# A unit whose new sandbox or code can't run dies after its start succeeded and Restart=always keeps it in a loop: look
# again once it has had time to, and say which unit and why, so the apply warns instead of leaving it for doctor.
if [ -n "${any}" ]; then
  sleep 6
  for u in "${host_units[@]}"; do
    if [ "$(systemctl show -p NRestarts --value "${u}")" != 0 ] || ! systemctl is-active -q "${u}"; then
      case " ${down[*]} " in *" ${u} "*) ;; *) down+=("${u}") ;; esac
    fi
  done
fi
if [ "${#down[@]}" -gt 0 ]; then
  for u in "${down[@]}"; do journalctl -u "${u}" -n 6 --no-pager -o cat 2>&1 || true; done
  echo "FAILED: ${down[*]} did not stay up (journalctl -u ${down[0]})"
  exit 1
fi
ok "agentlab units enabled"
