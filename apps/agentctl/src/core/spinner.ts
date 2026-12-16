// The running step of steps.ts, drawn on a thread of its own: agentctl blocks in synchronous commands (docker, git) for
// minutes, which would freeze a timer on the main thread. It draws only while the main thread isn't writing (the shared
// lock), and only the running line, over itself, so nothing above it flickers. `Spinner` is the service; the thread
// steps.ts starts from this file runs it.
import { Context, Effect, Layer } from 'effect';
import { writeSync } from 'node:fs';
import { activeLine, MIN_WIDTH, PLAIN, type Progress, type Style, width } from '@/core/utils/look.ts';

interface Step {
  label: string;
  started: number;
  progress?: Progress;
}

interface Message {
  shared?: SharedArrayBuffer;
  style?: Style;
  id?: number;
  label?: string;
  started?: number;
  progress?: Progress;
}

export interface Listener {
  onmessage: ((e: MessageEvent<Message>) => void) | null;
}

export interface SpinnerApi {
  // take the main thread's messages (the steps and the style) and draw the running one every 80 ms
  draw(thread: Listener): Effect.Effect<void>;
}

const columns = (): number | undefined => {
  try {
    return process.stdout.getWindowSize()[0];
  } catch {
    return process.stdout.columns;
  }
};

export class Spinner extends Context.Service<Spinner, SpinnerApi>()('agentlab/Spinner') {
  static make(): SpinnerApi {
    return {
      draw: (thread) =>
        Effect.sync(() => {
          const steps = new Map<number, Step>();
          let shared: Int32Array | null = null;
          let style: Style = PLAIN;
          let frame = 0;

          thread.onmessage = (e) => {
            const m = e.data;
            if (m.shared) shared = new Int32Array(m.shared);
            if (m.style) style = m.style;
            if (m.id !== undefined && m.label !== undefined)
              steps.set(m.id, { label: m.label, started: m.started ?? Date.now() });
            const step = m.id === undefined ? undefined : steps.get(m.id);
            if (step && m.progress) step.progress = m.progress;
          };

          setInterval(() => {
            if (!shared) return;
            const step = steps.get(Atomics.load(shared, 1));
            if (!step || Atomics.compareExchange(shared, 0, 0, 1) !== 0) return;
            try {
              const cols = columns();
              const w = cols !== undefined && cols < MIN_WIDTH ? cols - 1 : width(cols);
              const text = activeLine(style, w, frame++, step.label, (Date.now() - step.started) / 1000, step.progress);
              writeSync(1, `\r${text}\u001B[K`); // over the old frame, no blank line between
            } finally {
              Atomics.store(shared, 0, 0);
            }
          }, 80);
        }),
    };
  }

  static layer: Layer.Layer<Spinner> = Layer.sync(Spinner, () => Spinner.make());
}

declare const self: Listener;

if (!Bun.isMainThread) Effect.runSync(Spinner.make().draw(self));
