// What the host reads off its disks: the mounts, how full each is, the disk images, and the conversions under way
// (agentctl's state files).
import { existsSync, readFileSync, readdirSync, statSync, statfsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Usage, Use } from '@agentlab/core/host';
import { emailKey } from '@agentlab/core/person-rules';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import { unitActive } from '@/core/run.ts';
import type { Host } from '@/core/host-context.ts';
import { MOUNTS, parseMounts } from './utils/storage.ts';

type Agent = ClusterJson['agents'][number];
type Convert = Usage['converts'][string];

interface Disks {
  readonly isMount: (path: string, mounts?: string) => Effect.Effect<boolean>;
  // {size, used, avail} in bytes, or null when nothing is mounted there.
  readonly usage: (path: string, mounts?: string) => Effect.Effect<Use | null>;
  readonly hostUsage: (path: string) => Effect.Effect<Use>;
  // {fs: as mounted at `mount`, converted: when its btrfs conversion finished}, what is known of each.
  readonly kind: (
    mount: string,
    disk: string,
    stateDir: string,
    mounts?: string,
  ) => Effect.Effect<{ fs?: string; converted?: number }>;
  readonly images: (
    disks: string,
    agents: readonly Agent[],
    perPerson: boolean,
    poolImage: string,
  ) => Effect.Effect<Usage['images']>;
  // Each disk's conversion under way: 'pool' holds every agent, a person's disk theirs.
  readonly converts: (host: Host, agents: readonly Agent[]) => Effect.Effect<Record<string, Convert>>;
  readonly mountPoints: (mounts?: string) => Effect.Effect<Set<string>>;
}

export class StorageDisksService extends Context.Service<StorageDisksService, Disks>()(
  'agentlab/storage/StorageDisksService',
) {
  static make(): Disks {
    // The mount points in /proc/self/mounts, in order.
    const mountLines = (mounts: string): string[][] => {
      try {
        return parseMounts(readFileSync(mounts, 'utf8'));
      } catch {
        return [];
      }
    };

    const useOf = (path: string): Use => {
      const s = statfsSync(path);
      const size = s.blocks * s.bsize;
      return { size, used: size - s.bfree * s.bsize, avail: s.bavail * s.bsize };
    };

    const isMounted = (path: string, mounts: string): boolean => {
      const target = resolve(path);
      return mountLines(mounts).some((f) => f[1] === target);
    };

    return {
      isMount: (path, mounts = MOUNTS) => Effect.sync(() => isMounted(path, mounts)),
      usage: (path, mounts = MOUNTS) => Effect.sync(() => (isMounted(path, mounts) ? useOf(path) : null)),
      hostUsage: (path) => Effect.sync(() => useOf(existsSync(path) ? path : '/')),
      kind: (mount, disk, stateDir, mounts = MOUNTS) =>
        Effect.sync(() => {
          const out: { fs?: string; converted?: number } = {};
          for (const f of mountLines(mounts)) if (f[1] === mount && f[2]) out.fs = f[2];
          try {
            const done = JSON.parse(readFileSync(join(stateDir, `convert-${disk}.json`), 'utf8')) as {
              state?: unknown;
              at?: unknown;
            };
            // agentctl's state file keeps epoch seconds
            if (done.state === 'done' && out.fs === 'btrfs')
              out.converted = Math.round(Number(done.at ?? 0) * SECOND_MS);
          } catch {
            // no conversion record
          }
          return out;
        }),
      images: (disks, agents, perPerson, poolImage) =>
        Effect.sync(() => {
          const names = new Set(perPerson ? agents.map((a) => basename(a.storage_unit)) : []);
          let files: string[];
          try {
            files = readdirSync(disks)
              .filter((n) => n.endsWith('.img'))
              .sort();
          } catch {
            return [];
          }
          const out: Usage['images'] = [];
          for (const file of files) {
            const path = join(disks, file);
            let st;
            try {
              st = statSync(path);
            } catch {
              continue;
            }
            const name = file.slice(0, -4);
            const used = perPerson ? names.has(name) : resolve(path) === resolve(poolImage || '/');
            out.push({ person: name, real: st.blocks * 512, size: st.size, changed: Math.round(st.mtimeMs), used });
          }
          return out;
        }),
      converts: (host, agents) =>
        Effect.gen(function* converting() {
          const out: Record<string, Convert> = {};
          let files: string[];
          try {
            files = readdirSync(host.paths.state)
              .filter((n) => n.startsWith('convert-') && n.endsWith('.json'))
              .sort();
          } catch {
            return out;
          }
          for (const file of files) {
            const name = file.slice('convert-'.length, -'.json'.length);
            let got: unknown;
            try {
              got = JSON.parse(readFileSync(join(host.paths.state, file), 'utf8'));
            } catch {
              continue;
            }
            if (typeof got !== 'object' || got === null || Array.isArray(got)) continue;
            const record = got as Record<string, unknown>;
            if (typeof record['state'] !== 'string' || record['state'] === 'done') continue;
            const on = agents.filter((a) => name === 'pool' || basename(a.storage_unit) === name);
            const running = yield* Effect.promise(() => unitActive(host.run, `agentlab-convert-${name}`));
            out[name] = {
              ...record,
              // agentctl's state file keeps epoch seconds
              ...(typeof record['at'] === 'number' ? { at: Math.round(record['at'] * SECOND_MS) } : {}),
              state: record['state'],
              agents: on.map((a) => a.id),
              owners: [...new Set(on.filter((a) => a.owner).map((a) => emailKey(a.owner)))].sort(),
              running,
            };
          }
          return out;
        }),
      mountPoints: (mounts = MOUNTS) => Effect.sync(() => new Set(mountLines(mounts).map((f) => f[1] ?? ''))),
    };
  }

  static readonly layer: Layer.Layer<StorageDisksService> = Layer.sync(StorageDisksService, () =>
    StorageDisksService.of(StorageDisksService.make()),
  );
}
