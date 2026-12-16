// Files and Linear's upload host, the parts that need no network: the addresses and names that are used, and the
// headers a file goes to Linear's storage with.
import { linearUpload, type FileType } from '@agentlab/core/docket';
import { safeName, sniff } from './sniff.ts';

export const LINEAR_FILE_MAX = 25 * 1024 * 1024; // bytes of one Linear file Docket shows

export function nameFromUrl(url: URL): string {
  const last = url.pathname.split('/').findLast((part) => part !== '') ?? '';
  try {
    return decodeURIComponent(last) || 'file';
  } catch {
    return last || 'file';
  }
}

// What a file fetched from Linear is served as: its type by its bytes (anything but an image or a PDF downloads) and a
// name safe to show.
export function linearFile(url: URL, bytes: Uint8Array): { type: string; name: string } {
  const sniffed = sniff(bytes);
  if (sniffed) return { type: sniffed, name: safeName(nameFromUrl(url), sniffed) };
  return {
    type: 'application/octet-stream',
    name: nameFromUrl(url)
      .replace(/[^\w.-]+/g, '_')
      .slice(0, 100),
  };
}

// Where a redirect from `base` goes, when it is Linear's upload host again.
export function redirectTarget(location: string | null, base: URL): URL | undefined {
  try {
    return linearUpload(new URL(location ?? '', base).href);
  } catch {
    return undefined;
  }
}

// The address Linear says to send a file to, when it is a plain https one.
export function linearPutUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password ? url : undefined;
  } catch {
    return undefined;
  }
}

export function uploadHeaders(type: FileType, given: { key: string; value: string }[]): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': type,
    'cache-control': 'public, max-age=31536000',
  };
  for (const h of given) headers[h.key.toLowerCase()] = h.value;
  return headers;
}
