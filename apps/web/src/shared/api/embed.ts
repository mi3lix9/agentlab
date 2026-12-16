import type { HubMessage } from '@agentlab/core/t3-frontend';
import { T3_APP_ORIGIN } from '@agentlab/core/embed-rules';
import { asksEmbed, EMBED_KEY, externalHref } from '@/shared/utils/embed';

/** Whether the hub is framed by the T3 desktop's frontend: `?embed=t3` once, then for as long as this tab lives. */
export function embedded(): boolean {
  const asked = asksEmbed(window.location.search);
  try {
    if (asked) sessionStorage.setItem(EMBED_KEY, '1');
    return asked || sessionStorage.getItem(EMBED_KEY) === '1';
  } catch {
    return asked; // storage blocked: only the address says
  }
}

const framed = (): boolean => window.parent !== window;

/** Tells the frame; delivered only when it is the desktop's origin. */
export function tellParent(message: HubMessage): void {
  if (framed()) window.parent.postMessage(message, T3_APP_ORIGIN);
}

/** Opens an address outside the hub: T3 opens it in the system browser when the hub is in its frame, else a new tab. */
export function openOutside(url: string): void {
  const href = externalHref(url, window.location.href);
  if (href === null) return;
  if (embedded() && framed()) tellParent({ source: 'agentlab', type: 'open-url', url: href });
  else window.open(href, '_blank', 'noopener');
}
