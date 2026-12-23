# shellcheck shell=bash
# Sourced by install steps. Exit 2 = manual step needed; agentctl install reports it and carries on.
set -euo pipefail
changed() { echo "changed: $*"; }
ok() { echo "ok: $*"; }
manual() { echo "MANUAL: $*"; exit 2; }
have() { command -v "$1" >/dev/null 2>&1; }
pick_package() {
  local p
  ls /var/lib/apt/lists/*Packages >/dev/null 2>&1 || DEBIAN_FRONTEND=noninteractive apt-get update -qq
  for p in "$@"; do
    # captured, not piped: under pipefail `apt-cache … | grep -q` fails whenever grep stops reading first
    if grep -q 'Candidate: [^(]' <<<"$(apt-cache policy "${p}" 2>/dev/null)"; then
      echo "${p}"
      return 0
    fi
  done
  return 1
}

keyrings=/usr/share/keyrings
apt_sources=/etc/apt/sources.list.d

# apt_repo NAME KEY_URL REPO_URL SUITE COMPONENT: a vendor's signed apt repository, in place of piping its install script
# to a shell. The key is the only one the source trusts, and apt checks every package against it. NAME's files are named
# as the vendors' own installers name them (NAME-archive-keyring.gpg, NAME.list), so one an installer made is replaced.
apt_repo() {
  local name=$1 key_url=$2 repo=$3 suite=$4 component=$5 key tmp
  apt_install ca-certificates curl gnupg
  key=${keyrings}/${name}-archive-keyring.gpg
  tmp=$(mktemp)
  curl -fsSL "${key_url}" -o "${tmp}"
  install -d -m 0755 "${keyrings}" "${apt_sources}"
  # an armored key is converted; a binary one is used as it is
  if grep -q 'BEGIN PGP PUBLIC KEY BLOCK' "${tmp}"; then
    gpg --batch --yes --dearmor -o "${key}" "${tmp}"
  else
    cp "${tmp}" "${key}"
  fi
  rm -f "${tmp}"
  chmod 0644 "${key}"
  echo "deb [signed-by=${key}] ${repo} ${suite} ${component}" >"${apt_sources}/${name}.list"
}

apt_install() {
  local missing=() p
  for p in "$@"; do
    # installed, not just known: a removed package keeps a dpkg -s entry while its config files stay
    grep -q '^Status: install ok installed' <<<"$(dpkg -s "${p}" 2>/dev/null)" || missing+=("${p}")
  done
  [ ${#missing[@]} -eq 0 ] && return 0
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}" >/dev/null
  changed "installed ${missing[*]}"
}
