# shellcheck shell=bash disable=SC2123  # setting PATH is this file's job
# Sourced by every bash (keep it plain shell): Homebrew, throttle shims first on PATH, then the owner's env vars. The
# agents' own tool shells (AGENT_TOOL_SHELL=1, set for Claude Code's Bash tool and Codex's shell tool only) also get the
# RTK wrappers (image/rtk-shims) ahead of everything.
case ":${PATH}:" in
  *:/home/linuxbrew/.linuxbrew/bin:*) ;;
  *) PATH="/home/linuxbrew/.linuxbrew/bin:/home/linuxbrew/.linuxbrew/sbin:${PATH}" ;;
esac
_rtk=${AGENT_RTK_SHIMS:-/usr/local/lib/agent-rtk}
_rest='' _ifs=${IFS}
IFS=:
for _dir in ${PATH}; do
  [ "${_dir}" = /usr/local/lib/agent-shims ] || [ "${_dir}" = "${_rtk}" ] || _rest="${_rest}${_rest:+:}${_dir}"
done
IFS=${_ifs}
PATH="/usr/local/lib/agent-shims${_rest:+:${_rest}}"
[ "${AGENT_TOOL_SHELL:-}" = 1 ] && PATH="${_rtk}:${PATH}"
unset _rest _ifs _dir _rtk
export PATH
# shellcheck source=/dev/null  # the owner's variables, written by the Accounts page
[ -r "${HOME}/.config/agent/env" ] && { set -a; . "${HOME}/.config/agent/env"; set +a; }
true
