#!/bin/sh
# Installs agentlab-local on macOS or Linux, then hands it the hub's command to do the rest, with no questions:
#   curl -fsSL https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/local-v0.2.0/apps/local/install.sh | sh -s -- --hub <address> --agent <name> --code <code>
# It downloads the binary for this system from the release of its own tag (TAG), checks it against the release's
# SHA256SUMS, and puts it in ~/.local/bin. When gh (GitHub CLI 2.55+) is installed it also checks the release's build
# provenance attestation and refuses a file that fails it; without gh it says so and installs on the checksum.
# AGENTLAB_LOCAL_BASE (a release's download folder), AGENTLAB_LOCAL_DIR (where it goes) and AGENTLAB_LOCAL_GH (the gh to
# use) change those. Every argument goes on to agentlab-local.
set -eu

REPO=Radwan-Albahrani/agentlab
TAG=local-v0.2.0
BASE=${AGENTLAB_LOCAL_BASE:-https://github.com/$REPO/releases/download/$TAG}
DIR=${AGENTLAB_LOCAL_DIR:-$HOME/.local/bin}
GH=${AGENTLAB_LOCAL_GH:-gh}

fail() {
  printf 'agentlab-local: %s\n' "$*" >&2
  exit 1
}

warn() {
  printf 'agentlab-local: %s\n' "$*" >&2
}

fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$2" "$1" || fail "could not download $1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1" || fail "could not download $1"
  else
    fail "needs curl or wget"
  fi
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

case $(uname -s) in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) fail "this is for macOS and Linux; on Windows, use install.ps1 in PowerShell" ;;
esac
case $(uname -m) in
  x86_64 | amd64) arch=x64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) fail "no build for $(uname -m)" ;;
esac
# an Apple silicon Mac running this shell under Rosetta still gets the arm64 build
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
  arch=arm64
fi
asset=agentlab-local-$os-$arch

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

fetch "$BASE/SHA256SUMS" "$tmp/SHA256SUMS"
fetch "$BASE/$asset" "$tmp/$asset"
want=$(awk -v a="$asset" '$2 == a { print $1 }' "$tmp/SHA256SUMS")
[ -n "$want" ] || fail "SHA256SUMS lists no $asset"
got=$(sha256 "$tmp/$asset")
[ "$got" = "$want" ] || fail "the download's checksum doesn't match SHA256SUMS: not installing it"

# the build provenance: GitHub's attestation that this release workflow built this exact file. Checked with gh when it
# can (no sign-in needed: the release carries the attestation); without a gh that can, the checksum is all there is
if ! command -v "$GH" >/dev/null 2>&1; then
  warn "no gh (GitHub CLI) found: installing on the checksum alone. With gh 2.55 or newer it also checks the build provenance."
elif ! "$GH" attestation verify --help </dev/null 2>&1 | grep -q -- --signer-workflow; then
  warn "this gh is too old to check build provenance (needs 2.55 or newer): installing on the checksum alone."
else
  fetch "$BASE/attestations.jsonl" "$tmp/attestations.jsonl"
  "$GH" attestation verify "$tmp/$asset" --repo "$REPO" --bundle "$tmp/attestations.jsonl" \
    --signer-workflow "$REPO/.github/workflows/local-release.yml" </dev/null >"$tmp/verify.log" 2>&1 ||
    fail "the download's build provenance doesn't verify: not installing it
$(cat "$tmp/verify.log")"
  printf 'Verified the build provenance of %s\n' "$asset"
fi

mkdir -p "$DIR"
bin=$DIR/agentlab-local
# an older one that is running: stopped, so the new one starts in its place
if [ -x "$bin" ]; then "$bin" stop >/dev/null 2>&1 || true; fi
chmod 755 "$tmp/$asset"
mv -f "$tmp/$asset" "$bin"
if [ "$os" = darwin ]; then codesign --force --sign - "$bin" >/dev/null 2>&1 || true; fi
printf 'Installed agentlab-local in %s\n' "$DIR"

case ":$PATH:" in
  *":$DIR:"*) ;;
  *)
    line="export PATH=\"$DIR:\$PATH\""
    # the shells' own start files where they exist, else a ~/.profile of its own
    found=
    for rc in "$HOME/.profile" "$HOME/.bashrc" "$HOME/.zshrc"; do
      [ -f "$rc" ] || continue
      found=1
      grep -qF "$line" "$rc" || printf '\n%s\n' "$line" >>"$rc"
    done
    [ -n "$found" ] || printf '%s\n' "$line" >"$HOME/.profile"
    printf 'Added %s to your PATH; new terminals find agentlab-local there.\n' "$DIR"
    ;;
esac

# it pairs, fetches its tunnel and starts in the background; nothing on this script's input (the download) is read
exec "$bin" "$@" </dev/null
