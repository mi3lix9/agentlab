// The cleanup, the host queue's `janitor` job (twice a day, at 80 % full, or from the hub; `janitor-preview` is the
// same with `dry`, which only lists, in seconds: it sizes no folder by walking it and leaves sharing package files to the
// real run). Per agent: orphaned processes (procs.service.ts), Docker leftovers (old unused volumes
// too), idle worktrees, rebuildable folders in scratch projects left alone for a week, old Turborepo cache entries, old
// agent transcripts, shared package files, and caches (caches.service.ts). The host agent's idle T3 worktrees and its
// caches (hostagent.service.ts), and Claude Code's session scratch, the host agent's and each agent's (scratch.service.ts).
// On the host: agentlab's own leftover containers, networks, volumes, temporary folders and, on a filling disk, Docker's
// old build cache (leftovers.service.ts). Each run is kept in cleanup.json for the hub. The rules and constants are here.
import { gigabytes } from '@agentlab/core/size-rules';
import type { CleanupItem } from '@agentlab/core/host';

export const SETTLED_HOURS = 6;
export const ORPHAN_DAYS = 2;
export const CACHES_AT = 70;
export const NOTICE_DAYS = 3; // untouched this long, a worktree with unsaved work goes too (saved as a ref)
export const SCRATCH_DAYS = 7; // untouched this long, a scratch project in the agent's home loses its rebuildable folders
export const SCRATCH_FULL_DAYS = 2; // the same while its storage fills up (CACHES_AT): a weekly project reinstalls them
export const TURBO_DAYS = 3; // a Turborepo cache entry (.turbo/cache) this old goes; every entry while storage fills
export const TRANSCRIPT_DAYS = 30; // Claude's and Codex's own session files this old go (T3 keeps each chat's record)
export const TRANSCRIPT_FULL_DAYS = 14; // the same while storage fills
export const TRANSCRIPTS = ['home/.claude/projects', 'home/.codex/sessions']; // under the agent's folder
export const AGENTS_AT_ONCE = 2;
export const LONG = { timeoutMs: 1_800_000 }; // a Docker prune, a worktree removal, a disk trim

export const DOCKER_PRUNE = `docker info >/dev/null 2>&1 || exit 0
docker container prune -f --filter until=24h >/dev/null
docker image prune -af --filter "until=\${IMAGES_AGE:-24h}" | tail -1
docker builder prune -af | tail -1
docker volume prune -f | tail -1
cut=$(( $(date +%s) - 86400 )) n=0
for v in $(docker volume ls -qf dangling=true); do
  t=$(date -d "$(docker volume inspect -f '{{.CreatedAt}}' "$v" 2>/dev/null)" +%s 2>/dev/null || echo "$cut")
  [ "$t" -lt "$cut" ] && docker volume rm "$v" >/dev/null 2>&1 && n=$((n + 1))
done
[ "$n" -eq 0 ] || echo "removed $n unused volumes older than a day"
true`;

// Every run. Not bun's cache: its files are hardlinked into every node_modules, so removing it frees nothing and the
// next install would make full copies again (caches.service.ts trims only its entries no node_modules uses).
export const CLEAR_CACHES = `npm cache clean --force 2>/dev/null
command -v pnpm >/dev/null && (cd /workspace && pnpm store prune >/dev/null 2>&1)
command -v brew >/dev/null && brew cleanup -s >/dev/null 2>&1
rm -rf ~/.cache/pip  # downloads only; there may be no pip command to purge it
command -v uv >/dev/null && uv cache clean >/dev/null 2>&1
for b in ~/.cache/puppeteer/*/; do ls -dt "$b"*/ 2>/dev/null | tail -n +2 | xargs -r rm -rf; done
rm -rf ~/.cache/node-gyp ~/.cache/go-build; true`;

// Only when the agent's storage is filling up: caches that cost a download to bring back.
export const CLEAR_MORE = `rm -rf ~/.cache/huggingface ~/.cache/dotslash ~/.cache/ms-playwright ~/.cache/puppeteer
command -v cargo >/dev/null && rm -rf ~/.cargo/registry/cache; true`;

export const gb = (bytes: number): string => gigabytes(bytes, 1, 'decimal');

// The worktrees agent-worktree-remove's last line names: "removed 2 worktrees: app/a app/b (why); kept: app/c (why)".
export function worktreeItems(agent: string, line: string): CleanupItem[] {
  const m = /^(?:would remove|removed) \d+ worktrees:(.*?)(?:; kept:(.*))?$/.exec(line.trim());
  if (!m) return [];
  const out: CleanupItem[] = [];
  for (const [list, outcome] of [
    [m[1] ?? '', 'cleaned'],
    [m[2] ?? '', 'skipped'],
  ] as const) {
    for (const w of list.matchAll(/\s*(\S+)(?: \(([^)]*)\))?/g)) {
      const name = w[1] ?? '';
      if (!name || name === 'none') continue;
      const why = w[2] ?? (outcome === 'cleaned' ? 'its chats are done' : '');
      out.push({ kind: 'worktree', agent, name, outcome, why, bytes: 0 });
    }
  }
  return out;
}

export interface Tidied {
  lines: string[]; // for the activity feed
  freed: number; // bytes the agent's disk gained
  items: CleanupItem[];
}

export type Step = (text: string) => void; // what the cleanup is doing now, for the hub's page

// One report line for what a part of the cleanup removed: "host: removed 3 folders (1.2 GB), 2 caches (0.4 GB)".
export function reportLine(who: string, items: readonly CleanupItem[], dry: boolean): string {
  const done = items.filter((i) => i.outcome === 'cleaned');
  if (!done.length) return '';
  return `${who}: ${dry ? 'would remove' : 'removed'} ${done.map((i) => `${i.name} (${gb(i.bytes)} GB)`).join(', ')}`;
}
