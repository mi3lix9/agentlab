// The briefs feature: every message the companion writes for the agent or the triage model, built from shared parts in one
// place (utils/parts.ts: the parts; utils/context.ts: where and who, and the messages around a request, by the context
// table of platform's chat/context.ts; utils/kinds.ts: one function per kind of brief). Nothing else composes prompt text.
export * as briefs from './utils/kinds.ts';
export type { OpenPoll } from './utils/parts.ts';
