// @agentlab/platform/changes: a service's changes feed. The owner writes its rows with triggers in the same transaction
// as each change (table.ts) and serves them (serve.ts); a reader follows one stream per service (subscribe.ts) and
// refetches only what changed. The shapes both sides share are in @agentlab/core/changes.
export * from './errors.ts';
export * from './serve.ts';
export * from './subscribe.ts';
export * from './table.ts';
