import type { Effect } from 'effect';

export interface Opened {
  address: string; // the tunnel's address, without a path
  exited: Effect.Effect<void>; // the tunnel went away by itself
}

export interface Checked {
  ok: boolean;
  why: string; // what failed, in the person's words; '' when ok
  at: number;
}
