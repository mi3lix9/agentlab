// What the mention runs work with from the agent's Accounts app (utils/types.ts MentionHostApi). The Accounts app builds
// it once; tests give theirs.
import { Context } from 'effect';
import type { MentionHostApi } from './types.ts';

export class MentionHost extends Context.Service<MentionHost, MentionHostApi>()('agentlab/mentions/MentionHost') {}
