// Docket service -> hub: someone has something new on Docket. Counts and identifiers only, never a title or a comment's
// text; the hub pushes one notification per case and shows a Needs-you row, both opening the issue on Docket.
// The hub serves it (on network agentlab-docket, which only the hub and the Docket service share).
import { z } from 'zod';
import { call, Done } from './rpc.ts';

export const NOTICE_KINDS = ['mention', 'reply', 'assigned', 'ask', 'invite', 'status'] as const;

export const notify = call({
  method: 'POST',
  path: '/api/docket-notify',
  input: z.object({
    person: z.string(), // their email
    kind: z.enum(NOTICE_KINDS),
    issue: z.string(), // the identifier (ENG-12), '' for an invitation to a board
    board: z.string(), // the board's key
    unread: z.number().int(), // their unread count after this one
  }),
  output: Done,
});
