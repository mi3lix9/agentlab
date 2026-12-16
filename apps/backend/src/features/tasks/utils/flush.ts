// What the companion keeps and shows is written when its work changed it, not on a timer: every piece of background
// work and every job ends with `touched`, and the writer set by main saves the tasks and publishes the hub's rows once
// for all the changes of that moment.
import { after, type Timer } from '@agentlab/platform/io/time';
import { log } from './host.ts';

const SETTLE_MS = 50; // changes this close together are written once

let writer: (() => Promise<void>) | undefined;
let timer: Timer | undefined;

// What writes (main sets it; tests leave it unset and write by hand).
export function writeWith(fn: (() => Promise<void>) | undefined): void {
  writer = fn;
  if (!fn) {
    timer?.cancel();
    timer = undefined;
  }
}

// Something may have changed what is kept or shown: write it soon.
export function touched(): void {
  if (!writer || timer) return;
  timer = after(SETTLE_MS, () => {
    timer = undefined;
    void writer?.().catch((error: unknown) => {
      log.warn('writing what changed failed:', error);
    });
  });
}
