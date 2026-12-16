#!/bin/bash
# Sysbox CE: agents run Docker inside without --privileged; sysbox-mgr needs no options of its own. Installs the pinned
# version, or upgrades an older one (Docker 29 asks for a time namespace, which Sysbox 0.6 lacks), and fuse3, whose
# fusermount3 Sysbox 0.7 needs and its package does not pull in.
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
v=${AGENTLAB_SYSBOX_VERSION:?the pinned Sysbox version (agentctl install sets it)}
OLD_DROPIN=/etc/systemd/system/sysbox-mgr.service.d/agentlab.conf

# The upstream version of the installed Sysbox CE ('0.6.7' of '0.6.7-0.linux'), '' when it is not installed.
installed_version() {
  local got
  got=$(dpkg-query -W -f='${db:Status-Status} ${Version}' sysbox-ce 2>/dev/null) || return 0
  case "${got}" in
    "installed "*)
      got=${got#installed }
      echo "${got%%-*}"
      ;;
  esac
}

install_sysbox() {
  local have
  have=$(installed_version)
  if [ -n "${have}" ] && dpkg --compare-versions "${have}" ge "${v}"; then
    ok "Sysbox CE ${have}"
    return 0
  fi
  [ -z "${have}" ] || echo "Sysbox CE ${have} is older than ${v}: upgrading"
  [ -z "$(docker ps -q)" ] || echo "note: installing Sysbox restarts Docker; running containers restart with it"
  apt_install jq
  local deb tmp want got
  deb=sysbox-ce_${v}.linux_$(dpkg --print-architecture).deb
  tmp=$(mktemp -d)
  curl -fsSL -o "${tmp}/${deb}" "https://github.com/nestybox/sysbox/releases/download/v${v}/${deb}"
  want=$(curl -fsSL "https://api.github.com/repos/nestybox/sysbox/releases/tags/v${v}" |
    jq -r --arg n "${deb}" '.assets[] | select(.name==$n) | .digest' | sed 's/^sha256://')
  got=$(sha256sum "${tmp}/${deb}" | cut -d' ' -f1)
  if [ -z "${want}" ] || [ "${want}" = null ] || [ "${want}" != "${got}" ]; then
    echo "Sysbox ${deb}: published checksum missing or different; not installing"
    exit 1
  fi
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${tmp}/${deb}" >/dev/null
  rm -rf "${tmp}"
  changed "installed Sysbox CE ${v}${have:+ (was ${have})}"
}

# fuse3 comes from the distro, whose apt checks its signature; what Sysbox needs is the program it installs.
install_fuse() {
  apt_install fuse3
  have fusermount3 || { echo "fusermount3 is missing after installing fuse3; Sysbox 0.7 needs it"; exit 1; }
}

# Our old drop-in passed --subid-range-size, which Sysbox lacks, so sysbox-mgr would not start.
remove_old_dropin() {
  local dropin=$1
  [ -f "${dropin}" ] || return 0
  grep -q -- '--subid-range-size' "${dropin}" || return 0
  rm -f "${dropin}"
  rmdir --ignore-fail-on-non-empty "$(dirname "${dropin}")"
  systemctl daemon-reload
  systemctl restart sysbox
  changed "removed ${dropin} (an unsupported sysbox-mgr flag from an earlier agentlab)"
}

main() {
  [ "${AGENTLAB_ISOLATION}" = sysbox ] || { ok "isolation is ${AGENTLAB_ISOLATION}: Sysbox not needed"; exit 0; }
  grep -qi microsoft /proc/version && manual "Sysbox cannot run on WSL: set isolation = \"unconfined\" (one person only)"
  install_fuse
  install_sysbox
  remove_old_dropin "${OLD_DROPIN}"
  if ! systemctl is-active --quiet sysbox; then
    systemctl restart sysbox || true
    systemctl is-active --quiet sysbox || { echo "sysbox is not running: journalctl -u sysbox-mgr -u sysbox-fs"; exit 1; }
    changed "started Sysbox"
  fi
  if grep -q sysbox-runc <<<"$(docker info --format '{{json .Runtimes}}')"; then
    ok "sysbox-runc registered with Docker"
  else
    echo "sysbox-runc is not registered with Docker"
    exit 1
  fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
