// Work started now and finished in the background: a listener that posts to a chat app, a slow part of a button's
// handler. Every failure is logged once per change, never dropped; tests and shutdown wait for all of it with
// settled(), whichever process started it. Durable or retried work is a queue job instead.
import { Failing, type Logger } from '../log/index.ts';

const failing = new Map<Logger, Failing>();
const running = new Set<Promise<void>>();

// fn() under a guard: a failure logs '<label> failed: ...', the next success after one '<label> works again'.
export async function guarded(log: Logger, label: string, fn: () => unknown): Promise<void> {
  let f = failing.get(log);
  if (!f) failing.set(log, (f = new Failing(log)));
  try {
    await fn();
    f.worked(label);
  } catch (error) {
    f.failed(label, error);
  }
}

export function later(log: Logger, label: string, fn: () => unknown): void {
  const p = guarded(log, label, fn).finally(() => running.delete(p));
  running.add(p);
}

// Wait until everything started with later() (and what it started) is done.
export async function settled(): Promise<void> {
  while (running.size) await Promise.all(running);
}
