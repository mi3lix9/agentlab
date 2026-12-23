#!/bin/bash
# shellcheck disable=SC2016  # single-quoted $HOME: expanded by the child bash and by the shell reading .bashrc
# The host agent's tools, installed where missing into its own HOME (set by agentctl, hostagent.ts), the way the
# agent image installs them (image/tools.sh). Runs as root.
# shellcheck source=../install/lib.sh
source "$(dirname "$0")/../install/lib.sh"
set +e  # one failed installer must not stop the others
fresh=""
have supervisord || fresh=1
# unzip, gnupg: bun.sh (Bun's zip and the signature of its checksums); nodejs: the launchers of Codex and mcp-remote;
# tmux: the Accounts app's sign-in flows
apt_install curl unzip gnupg git gh nodejs tmux supervisor
# the package's own supervisord runs nothing for us: the host agent runs its own (agentlab-host-agent.service)
[ -n "${fresh}" ] && systemctl disable -q --now supervisor 2>/dev/null
mkdir -p "${HOME}/logs" "${HOME}/.local/bin"
rc=0
# tool NAME FILE COMMAND: run COMMAND (logged to ~/logs/NAME.log) unless FILE exists
tool() {
  [ -e "${HOME}/$2" ] && return 0
  if timeout 900 bash -c "set -o pipefail; $3" >"${HOME}/logs/$1.log" 2>&1; then
    changed "installed $1"
  else
    echo "FAILED: $1 (see ${HOME}/logs/$1.log)"
    rc=1
  fi
}
# the installer refuses root unless told this is meant: the host agent runs as root
tool claude .local/bin/claude 'curl -fsSL https://claude.ai/install.sh | CLAUDE_INSTALL_ALLOW_SUDO=1 bash'
# Bun's release zip is checked against its published SHASUMS256.txt (bun.sh); Claude's, T3's installers check their downloads themselves
tool bun .bun/bin/bun "bash '$(dirname "${BASH_SOURCE[0]}")/bun.sh'"
tool codex .bun/bin/codex '"${HOME}/.bun/bin/bun" add -g @openai/codex@latest'
tool teamclaude .bun/bin/teamclaude '"${HOME}/.bun/bin/bun" add -g @karpeleslab/teamclaude@latest'
tool mcp-remote .bun/bin/mcp-remote '"${HOME}/.bun/bin/bun" add -g mcp-remote@latest'
tool t3 .local/bin/t3 'curl -fsSL https://t3.codes/install.sh | sh'
# its interactive shells (T3's terminal) find the tools too
grep -q '# agentlab host agent' "${HOME}/.bashrc" 2>/dev/null \
  || printf '%s\n' '# agentlab host agent' 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"' >>"${HOME}/.bashrc"
exit "${rc}"
