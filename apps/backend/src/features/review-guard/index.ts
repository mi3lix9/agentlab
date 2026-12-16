// The review-guard feature: the agent's PreToolUse hook (the `review-guard` command) that keeps a review chat, and the chats
// it starts, from writing to GitHub, pushing or messaging anyone, whatever the brief or a repository's text says. A review's
// chats are the ones whose first message carries the review mark (platform/review/brief); the Accounts app says which.
import { Layer } from 'effect';
import { ReviewGuardOwnerClient } from './owner.client.ts';
import { ReviewGuardService } from './service.ts';

export { ReviewLookupFailed } from './errors.ts';
export { ReviewGuardOwnerClient, ReviewGuardService };
export { commandsOf, refusal, refusalOf, refuseCommand, refuseTool, type ToolCall } from './utils/rules.ts';

export const ReviewGuardLayer = Layer.mergeAll(ReviewGuardService.layer, ReviewGuardOwnerClient.layer);
