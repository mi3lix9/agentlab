// The disks the host measured, as the screens and the inbox read them.
import type { Usage } from '@agentlab/core/host';

export interface Disk {
  size: number;
  used: number;
  avail: number;
}

// Each person's disk, by lowercase email.
export function peopleDisks(usage: Usage | null): Map<string, Disk | null> {
  return new Map(Object.entries(usage?.people ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
}

// agentlab's one disk budget as a disk, once the watcher measured it: the figure the Storage page leads with.
export function budgetDisk(usage: Usage | null): Disk | null {
  const b = usage?.budget;
  return b ? { size: b.budget, used: b.used, avail: Math.max(0, b.budget - b.used) } : null;
}
