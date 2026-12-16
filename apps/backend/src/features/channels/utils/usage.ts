// What the `usage` tool tells the agent about its account pool: each account with each window's used and left percent and
// its reset. An account is only ever "account n" (never its name, which may be an email), the provider says which it is.
import type { PoolAccount } from '@agentlab/core/accounts';
import { DAY_MS, HOUR_MS, MINUTE_MS, stamp } from '@agentlab/platform/utils/time';

// "2h 10m", "3d 4h", "under a minute"; the two largest units that are not zero.
export function inText(ms: number): string {
  if (ms < MINUTE_MS) return 'under a minute';
  const days = Math.floor(ms / DAY_MS);
  const hours = Math.floor((ms % DAY_MS) / HOUR_MS);
  const minutes = Math.floor((ms % HOUR_MS) / MINUTE_MS);
  const parts = days ? [`${days}d`, `${hours}h`] : [`${hours}h`, `${minutes}m`];
  return parts.filter((p) => !p.startsWith('0')).join(' ');
}

export function usageOf(accounts: PoolAccount[], now: number) {
  return accounts.map((a, i) => ({
    account: `account ${i + 1}`,
    provider: a.provider,
    current: a.current,
    state: a.disabled ? 'disabled' : a.problem ? 'needs a new sign-in' : a.resting ? `resting: ${a.resting}` : 'ready',
    windows: a.windows.map((w) => ({
      label: w.label,
      usedPercent: w.used,
      leftPercent: Math.max(0, Math.round((100 - w.used) * 10) / 10),
      resetsAt: w.resetsAt === null ? null : stamp(w.resetsAt),
      resetsIn: w.resetsAt === null ? null : w.resetsAt <= now ? 'now' : inText(w.resetsAt - now),
    })),
  }));
}
