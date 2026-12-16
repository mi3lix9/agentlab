// What the frontend's builds are: where they live, which one is wanted, and what the host's record of them says now.
import type { BuildKey, BuildState, T3Frontend } from '@agentlab/core/t3-frontend';
import type { T3FrontendAccess } from '@agentlab/platform/cluster';
import { join } from 'node:path';

export const FOLDER = 't3-frontend'; // <data>/t3-frontend: builds/<id>/, the `current` link and state.json
export const STATE_FILE = 'state.json';
export const KEY_FILE = 'key.pem'; // <data>/secrets/t3-frontend: the server's one signing key
export const NOT_IN_RELEASE = 'the T3 frontend overlay is not in this release yet';

export const folderOf = (data: string): string => join(data, FOLDER);
export const keyFolderOf = (data: string): string => join(data, 'secrets', FOLDER);
export const buildsOf = (data: string): string => join(folderOf(data), 'builds');
export const currentOf = (data: string): string => join(folderOf(data), 'current');
export const cacheOf = (data: string): string => join(folderOf(data), 'cache'); // the build script's git, node_modules and output cache

// T3's release tag for a version.
export const tagOf = (version: string): string => `v${version}`;

export const sameKey = (a: BuildKey | null, b: BuildKey): boolean => a?.t3 === b.t3 && a.release === b.release;

// A build's folder name: the T3 version and the agentlab release it is made of (both are folder-safe by construction).
export const idOf = (key: BuildKey): string => `${key.t3}_${key.release}`.replace(/[^\w.-]/g, '-');

const numbers = (version: string): number[] => version.split(/[.+-]/).map((part) => Number.parseInt(part, 10) || 0);

// The highest of the versions (numbers compared part by part), '' for none.
export function newest(versions: readonly string[]): string {
  const known = versions.filter(Boolean);
  const higher = (a: string, b: string): number => {
    const [x, y] = [numbers(a), numbers(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] ?? 0) - (y[i] ?? 0);
      if (d !== 0) return d;
    }
    return 0;
  };
  return known.reduce((best, v) => (higher(v, best) > 0 ? v : best), known[0] ?? '');
}

// The T3 version to build for: the cluster's pin, else the newest an agent's T3 reports.
export const versionFor = (pinned: string, reported: readonly string[]): string => pinned || newest(reported);

// What the loop does about a wanted build: nothing, wait for the one running (one that has run `staleMs` has lost its
// process), or start one. A failed key is not tried again by itself (a person asks, or the key changes).
export function due(
  state: BuildState,
  wanted: BuildKey,
  now: number,
  staleMs: number,
): 'current' | 'building' | 'failed' | 'build' {
  if (sameKey(state.good, wanted)) return 'current';
  if (state.building && now - state.building.since < staleMs) return 'building';
  if (sameKey(state.failed, wanted)) return 'failed';
  return 'build';
}

// The state of the card.
export function stateOf(state: BuildState, wanted: BuildKey, served: boolean): T3Frontend['state'] {
  if (!served) return 'off';
  if (state.building) return 'building';
  if (sameKey(state.good, wanted)) return 'ready';
  if (sameKey(state.failed, wanted)) return 'failed';
  return state.good ? 'ready' : 'none'; // an older build serves until the wanted one is made
}

export function summary(
  state: BuildState,
  wanted: BuildKey,
  served: boolean,
  access: Pick<T3FrontendAccess, 'url' | 'note'>,
  fingerprint: string,
): T3Frontend {
  return {
    state: stateOf(state, wanted, served),
    url: access.url,
    note: access.note,
    fingerprint,
    wanted: wanted.t3,
    t3: state.good?.t3 ?? '',
    release: state.good?.release ?? '',
    builtAt: state.good?.at ?? null,
    since: state.building?.since ?? null,
    error: sameKey(state.failed, wanted) ? (state.failed?.why ?? '') : '',
  };
}
