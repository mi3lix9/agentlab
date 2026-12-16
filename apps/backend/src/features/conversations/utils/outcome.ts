// What an ask of the companion came to: done, or why not. A failed one is shown to the person as the reason, never lost.
import { UnrecoverableError } from 'bullmq';

export type Outcome = { ok: true } | { ok: false; reason: string };

export const done: Outcome = { ok: true };

export function refused(reason: string): Outcome {
  return { ok: false, reason };
}

// An ask the companion refused: its job ends there (never tried again) and its reason travels back to the hub.
export class AskRefused extends UnrecoverableError {
  constructor(reason: string) {
    super(reason);
    this.name = 'AskRefused';
  }
}

// Throws the refusal of an outcome that is not ok.
export function settle(outcome: Outcome): void {
  if (!outcome.ok) throw new AskRefused(outcome.reason);
}
