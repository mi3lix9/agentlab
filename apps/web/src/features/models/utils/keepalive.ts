import type { KeepaliveProvider } from '@agentlab/core/keepalive';
import { ago, capitalize, reasonLine, span } from '@/shared/utils/format';
import { SECOND_MS } from '@/shared/utils/time-units';

// How the hub names a provider by T3's driver; one it doesn't know shows the driver's own name, capitalized.
const PROVIDERS: Record<string, { name: string; brand: string }> = {
  claudeAgent: { name: 'Claude', brand: 'claude' },
  codex: { name: 'Codex', brand: 'codex' },
};

export function providerOf(driver: string): { name: string; brand: string } {
  return PROVIDERS[driver] ?? { name: capitalize(driver), brand: '' };
}

// a time never breaks inside itself on a phone, only between the parts of the line
const together = (text: string) => text.replaceAll(' ', ' ');

/** "Last ping 3 min ago", "Last ping failed 2 h ago: …", "Not pinged yet". */
export function lastPing(p: KeepaliveProvider, now = Date.now()): string {
  if (!p.last) return 'Not pinged yet';
  const when = ago(p.last.at, now);
  if (p.last.ok) return together(`Last ping ${when}`);
  return `Last ping failed ${when}${p.last.reason ? `: ${reasonLine(p.last.reason)}` : ''}`;
}

/** "Next ping in 4 h 52 min", "Next ping now"; '' when none is scheduled. */
export function nextPing(p: KeepaliveProvider, now = Date.now()): string {
  if (p.next === null) return '';
  const left = p.next - now;
  return together(left < 45 * SECOND_MS ? 'Next ping now' : `Next ping in ${span(left)}`);
}
