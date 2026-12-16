// What the update's services and its command share.
import type { Failed, TimeoutExpired } from '@/core/util.ts';

// What a command that runs programs fails with.
export type RunFailure = Failed | TimeoutExpired;
