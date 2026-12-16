#!/bin/bash
# codebase-memory-mcp for the host agent's code index, the way the agent image installs it (image/Dockerfile): the
# portable static binary, pinned by version and checksum. Usage: codebase-memory.sh DEST, with CBM_VERSION and
# CBM_SHA256 set (agentctl, hostagent.ts); it lands in DEST/codebase-memory-mcp. A failed install leaves no DEST behind.
# Runs as root.
set -euo pipefail
dest=$1
: "${CBM_VERSION:?}" "${CBM_SHA256:?}"
tmp=$(mktemp -d)
done=""
trap 'rm -rf "${tmp}"; [ -n "${done}" ] || rm -rf "${dest}"' EXIT
curl -fsSL -o "${tmp}/cbm.tar.gz" \
  "https://github.com/DeusData/codebase-memory-mcp/releases/download/v${CBM_VERSION}/codebase-memory-mcp-linux-amd64-portable.tar.gz"
echo "${CBM_SHA256}  ${tmp}/cbm.tar.gz" | sha256sum -c --quiet -
tar -xzf "${tmp}/cbm.tar.gz" -C "${tmp}" codebase-memory-mcp
rm -rf "${dest}"
mkdir -p "${dest}"
install -m 755 "${tmp}/codebase-memory-mcp" "${dest}/codebase-memory-mcp"
"${dest}/codebase-memory-mcp" --version
done=1
