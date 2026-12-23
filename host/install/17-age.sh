#!/bin/bash
# age (the distro's package), only with a [backups] recipient: the nightly set is encrypted with it.
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
[ -n "${AGENTLAB_BACKUP_AGE:-}" ] || { ok "backups not encrypted: age not needed"; exit 0; }
have age && { ok "age $(age --version 2>/dev/null | head -1)"; exit 0; }
apt_install age
