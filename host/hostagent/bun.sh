#!/bin/bash
# Bun for the host agent's home (tools.sh), where Bun's own installer puts it (~/.bun/bin/bun), but checked first: the
# release's checksum list must verify against the Bun release key the repo ships (cli/bun-release-key.asc, the key the
# dependency upgrade checks Bun with), and the zip against that list. Runs as root.
set -euo pipefail
key="$(dirname "${BASH_SOURCE[0]}")/../../cli/bun-release-key.asc"
case "$(uname -m)" in
  x86_64 | amd64)
    target=linux-x64
    # no AVX2: Bun's baseline build, as its installer picks
    grep -qw avx2 /proc/cpuinfo || target=linux-x64-baseline
    ;;
  aarch64 | arm64) target=linux-aarch64 ;;
  *)
    echo "no Bun release for $(uname -m)"
    exit 1
    ;;
esac
base=https://github.com/oven-sh/bun/releases/latest/download
bin="${BUN_INSTALL:-${HOME}/.bun}/bin"
tmp=$(mktemp -d)
trap 'rm -rf "${tmp}"' EXIT
curl -fsSL -o "${tmp}/bun-${target}.zip" "${base}/bun-${target}.zip"
curl -fsSL -o "${tmp}/SHASUMS256.txt.asc" "${base}/SHASUMS256.txt.asc"
mkdir -m 700 "${tmp}/gnupg"
gpg --homedir "${tmp}/gnupg" --batch --import "${key}" 2>/dev/null
# the sums are read from what gpg verified, never a loose copy
gpg --homedir "${tmp}/gnupg" --batch --output "${tmp}/SHASUMS256.txt" --decrypt "${tmp}/SHASUMS256.txt.asc" 2>/dev/null
want=$(awk -v f="bun-${target}.zip" '$2 == f { print $1 }' "${tmp}/SHASUMS256.txt")
[ -n "${want}" ] || { echo "the checksum list has none for bun-${target}.zip"; exit 1; }
echo "${want}  ${tmp}/bun-${target}.zip" | sha256sum -c --quiet -
unzip -oq "${tmp}/bun-${target}.zip" -d "${tmp}"
mkdir -p "${bin}"
install -m 755 "${tmp}/bun-${target}/bun" "${bin}/bun.new"
mv -f "${bin}/bun.new" "${bin}/bun"
"${bin}/bun" --version
