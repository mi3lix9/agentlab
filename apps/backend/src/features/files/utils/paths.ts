// Where the files are: people's uploads (images and PDFs, known by their bytes) kept under <data>/docket/files, and the
// images of issues imported from Linear, which only load with the board's Linear key: kept in a size-capped cache inside.
import { join } from 'node:path';
import { sha256Hex } from '@agentlab/platform/utils/hash';
import type { Cached } from './types.ts';

export const CACHE_MAX = 256 * 1024 * 1024; // bytes of Linear files kept; the oldest go first

export const attachmentPath = (id: string): string => `/api/docket/attachment?id=${id}`;

export const isUploadId = (id: string): boolean => /^[a-f0-9]{32}$/.test(id);

export const uploadPath = (dir: string, id: string): string => join(dir, id);

export const uploadMetaPath = (dir: string, id: string): string => join(dir, `${id}.json`);

export const cacheDir = (dir: string): string => join(dir, 'linear');

const cacheName = (url: string): string => sha256Hex(url);

export const cachePath = (dir: string, url: string): string => join(cacheDir(dir), cacheName(url));

export const cacheMetaPath = (dir: string, url: string): string => join(cacheDir(dir), `${cacheName(url)}.json`);

// The cache's own copies (uploads stay), oldest first, that go until the rest fit `max`.
export function evicted(entries: Cached[], max: number): Cached[] {
  const own = entries.filter((m) => !m.upload).toSorted((a, b) => a.at - b.at);
  let total = own.reduce((sum, m) => sum + m.size, 0);
  const gone: Cached[] = [];
  for (const m of own) {
    if (total <= max) break;
    gone.push(m);
    total -= m.size;
  }
  return gone;
}
