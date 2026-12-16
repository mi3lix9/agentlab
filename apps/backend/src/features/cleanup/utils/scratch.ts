// What the cleanup knows about the scratch Claude Code keeps for each session (scratch.service.ts removes it):
// <tmp>/claude-<uid>/<project>/<session>/scratchpad/..., in the host's /tmp for the host agent and in each agent's own /tmp.
// Scratch is throwaway by definition: what a helper builds there (T3 frontend builds fill it with gigabytes of caches)
// can be made again.
export const SESSION_DAYS = 2; // a session folder with nothing touched in it this long goes
export const BUILD_CACHE_HOURS = 6; // while the disk is above its warning level, a big scratch folder untouched this long goes
export const BUILD_CACHE_MIN_BYTES = 256_000_000; // "big": smaller folders are not worth losing a helper's files for
export const CLAUDE_TMP = /^claude-\d+$/; // Claude Code's folder per user id in /tmp
export const SCRATCHPAD = 'scratchpad';
