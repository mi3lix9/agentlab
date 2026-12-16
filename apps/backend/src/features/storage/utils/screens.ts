// The Storage screen: each person's disk, the pool and the budget, the disk images, and the breakdown of what the agents
// keep (stored, on-disk sizes, and one "used" figure that adds up).
import type { Usage } from '@agentlab/core/host';
import { owners } from '@agentlab/platform/cluster';
import { converts } from '@/features/agents/index.ts';
import { shown, shownProfiles, type View } from '@/features/display/index.ts';
import { peopleDisks } from '@/core/utils/disks.ts';

type Json = Record<string, unknown>;

// [{email, agents, size?, ...}]: each person in scope with their disk and the agents on it.
function peopleRows(v: View, usage: Usage | null): Json[] {
  const disks = peopleDisks(usage);
  const visible = new Set(shownProfiles(v.ctx));
  const out: Json[] = [];
  for (const [email, ids] of owners(v.ctx.cluster)) {
    if (!shown(v.ctx, `person.${email}`) || !ids.some((a) => visible.has(a))) continue;
    out.push({ email, agents: ids.filter((a) => visible.has(a)), ...disks.get(email) });
  }
  return out;
}

// Every disk image (an admin's: it's ops) with its real size; an unused one with what a look inside found.
async function diskImages(v: View, usage: Usage | null): Promise<Json[]> {
  const out: Json[] = [];
  for (const i of usage?.images ?? []) {
    const row: Json = { ...i };
    if (!i.used) {
      try {
        row['peek'] = (await v.services.host.api.peek({ disk: i.person })).peek;
      } catch {
        row['peek'] = null;
      }
    }
    out.push(row);
  }
  return out;
}

export async function storage(v: View): Promise<Json> {
  const snapshot = await v.services.host.snapshot();
  const u = snapshot.usage;
  const mode = v.ctx.cluster.storage.mode;
  const manage = shown(v.ctx, 'storage.manage');
  const kinds = new Set(['cleanup', 'alert', 'scan', 'restart', 'storage']);
  const out: Json = {
    reported: u !== null,
    mode,
    manage,
    pool: mode === 'shared' && manage ? (u?.pool ?? null) : null,
    people: mode === 'per-person' ? peopleRows(v, u) : [],
    converts: converts(v, u),
    images: manage ? await diskImages(v, u) : [],
    events: manage ? snapshot.events.filter((e) => kinds.has(e.kind)).slice(0, 30) : [],
  };
  const b = u?.budget;
  if (manage && b) out['budget'] = b;
  const scan = u?.scan;
  if (scan?.stored) {
    // an older scan measured file sizes, not what they take on disk
    const profs: Json[] = [];
    for (const prof of shownProfiles(v.ctx)) {
      const mine = scan.items.filter((i) => i.agent === prof);
      const total = mine.find((i) => i.path === '')?.bytes ?? 0;
      if (!total) continue;
      const top = mine
        .filter((i) => i.path && !i.path.includes('/'))
        .map((i) => ({ path: i.path, bytes: i.bytes }))
        .sort((a, b) => b.bytes - a.bytes);
      profs.push({ name: prof, total, top, biggest: biggest(mine) });
    }
    const shownScan: Json = { at: scan.at, took: scan.took, profiles: profs };
    const pool = out['pool'] as { used: number } | null;
    if (pool && manage) shownScan['reconcile'] = reconcile(pool, scan);
    out['scan'] = shownScan;
  }
  return out;
}

const FOLDER_HINTS: [string, string][] = [
  [
    'home/.local/share/docker',
    "Docker inside the agent: images, containers and volumes (cleanup prunes what's unused)",
  ],
  ['home/.local/share', 'Tool data, including Docker inside the agent'],
  ['home/.cache', 'Tool and package caches; they rebuild themselves'],
  ['home/.bun', "Bun's package store, shared by every node_modules"],
  ['home/.t3', 'T3: chats, attachments and its runtime'],
  ['home/.codex', 'Codex sessions and history'],
  ['home/.npm', 'npm cache'],
  ['home/.claude', 'Claude Code sessions and settings'],
  ['workspace/worktrees', 'Worktrees for agent chats; idle ones are removed'],
  ['linuxbrew', 'Homebrew tools'],
];

// One line on what a folder is, for the Storage screen.
export function folderHint(path: string): string {
  for (const [prefix, hint] of FOLDER_HINTS) if (path === prefix || path.startsWith(`${prefix}/`)) return hint;
  const parts = path.split('/');
  if (parts[0] === 'home' && parts.length > 1 && !(parts[1] ?? '').startsWith('.')) {
    return "A scratch folder in the agent's home; node_modules and venvs go after 2 days untouched";
  }
  if (parts[0] === 'workspace' && parts.length === 2) return 'A repository the agent works in';
  return '';
}

function depth(path: string): number {
  return path.split('/').length - 1;
}

// The largest second-level folders, each named by the subfolder holding most of it (home/.local becomes
// home/.local/share/docker when that is 13 of its 14 GB).
export function biggest(rows: { path: string; bytes: number }[], n = 6, dominant = 0.6): Json[] {
  const sizes = new Map(rows.filter((i) => i.path).map((i) => [i.path, i.bytes]));
  const out: { path: string; bytes: number; hint: string }[] = [];
  for (const [path, size] of sizes) {
    if (depth(path) !== 1) continue;
    let name = path;
    for (;;) {
      let big: [string, number] | undefined;
      for (const [p, b] of sizes) {
        if (p.startsWith(`${name}/`) && depth(p) === depth(name) + 1 && (!big || b > big[1])) big = [p, b];
      }
      if (!big || big[1] < dominant * size) break;
      name = big[0];
    }
    out.push({ path: name, bytes: sizes.get(name) ?? 0, hint: folderHint(name) });
  }
  return out.sort((a, b) => b.bytes - a.bytes).slice(0, n);
}

// How the agents' stored bytes add up to the pool's used figure: the disk's own bookkeeping, and the change since.
export function reconcile(
  pool: { used: number },
  scan: { units?: Record<string, number>; items: { path: string; bytes: number }[] },
): Json | null {
  const atScan = Object.values(scan.units ?? {}).reduce((a, b) => a + b, 0);
  const folders = scan.items.filter((i) => i.path === '').reduce((a, i) => a + i.bytes, 0);
  if (!atScan || !folders) return null;
  return { now: pool.used, atScan, folders, overhead: Math.max(0, atScan - folders), since: pool.used - atScan };
}
