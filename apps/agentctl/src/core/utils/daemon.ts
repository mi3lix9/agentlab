// Docker's daemon.json, which agentlab, Sysbox's installer and the host's admin all write: agentctl only ever merges its
// own keys into what is there and keeps every other one.
import { isObject } from '@/core/util.ts';

export const DAEMON_JSON = '/etc/docker/daemon.json';

// The settings in daemon.json's text: {} when there is none or it is blank, null when it is not a JSON object (nothing can
// be merged into it).
export function daemonSettings(text: string | undefined): Record<string, unknown> | null {
  if (!text?.trim()) return {};
  try {
    const got: unknown = JSON.parse(text);
    return isObject(got) ? got : null;
  } catch {
    return null;
  }
}

// daemon.json with the DNS servers containers use set, every other setting as it was (Sysbox's runtime, BuildKit's GC,
// whoever's keys); null when the file is not a JSON object.
export function daemonWithDns(text: string | undefined, dns: readonly string[]): string | null {
  const got = daemonSettings(text);
  return got === null ? null : `${JSON.stringify({ ...got, dns }, null, 2)}\n`;
}
