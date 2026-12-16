// Relations as Linear has them: blocks, blocked by (kept as the other blocks this one), related, duplicate.
import type { relations } from '@/features/issues/schema.ts';

export const KINDS = ['blocks', 'related', 'duplicate', 'blocked_by'] as const;
export type RelationKind = (typeof KINDS)[number];

export const INVERSE = { blocks: 'blocked_by', duplicate: 'duplicated_by', related: 'related' } as const;

type RelationRow = typeof relations.$inferSelect;

// Whether the relation counts: not removed here, and not one issue of Linear's related to itself.
export const liveRelation = (r: RelationRow): boolean => !r.gone && (r.issue === '' || r.to === '' || r.issue !== r.to);
