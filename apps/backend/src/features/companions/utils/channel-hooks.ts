// The companion's own handling on its channels, where it differs from the channels service's defaults: each hook here
// is asked by the service (contracts/channels HookAsk) and its answer used; a hook not listed leaves that concern to
// the defaults (the owner and the access list give work, a trigger word or a mention calls it, Markdown as the app
// shows it). An agent may add one here to change how this companion handles a concern; none can loosen the service's
// floor (no bulk messaging, the WhatsApp contacted-first rule, the rate limits). Nothing is overridden today.
import type { HookAnswer, HookAsk, HookName } from '@agentlab/core/channels';

type Handler<H extends HookName> = (
  ask: Extract<HookAsk, { hook: H }>,
) => Promise<Extract<HookAnswer, { hook: H }>> | Extract<HookAnswer, { hook: H }>;

export const HOOKS: { [H in HookName]?: Handler<H> } = {};

export function served(): HookName[] {
  return Object.keys(HOOKS) as HookName[];
}

// The answer to one ask, or null when the hook isn't served here (the service then takes its default).
export async function answer(ask: HookAsk): Promise<HookAnswer | null> {
  const handler = HOOKS[ask.hook] as Handler<typeof ask.hook> | undefined;
  return handler ? handler(ask) : null;
}
