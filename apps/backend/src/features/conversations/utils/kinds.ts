// What a conversation is, worked out in one place from the facts a task row holds: the head, the placement and the hub's
// case screen all read the kind from here, so none of them guesses it again.
import type { ConversationKind as Kind } from '@agentlab/core/conversation-rules';
import { VACATION_DIGEST_VIA, VACATION_TEAM_VIA, VACATION_VIA } from '@agentlab/core/vacation-rules';

export type { Kind };

// The facts a kind is read from: a task row's columns (the companion reads them from its record, the hub from the row).
export interface KindFacts {
  kind: string; // the row's coarse kind: task, errand or review
  via: string | null | undefined; // how it started (the audit's via)
  case: { head: string } | null; // the owner's case for it, null when it has none
  party: string; // owner, colleague or errand
}

export function kindOf(f: KindFacts): Kind {
  if (f.via === VACATION_TEAM_VIA) return 'team_look';
  if (f.via === VACATION_DIGEST_VIA) return 'digest';
  if (f.kind === 'review') return 'review';
  if (f.via === VACATION_VIA) return 'reply';
  if (f.case?.head === 'errand' || f.party === 'errand') return 'errand';
  if (f.case || f.party === 'colleague') return 'case';
  return 'task';
}
