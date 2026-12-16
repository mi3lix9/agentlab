// What every check records.
import type { Checks } from '@/features/stacks/index.ts';

export type Fact = Parameters<Checks['add']>; // a check's id, ok, message, fix and severity
