// Quiet output for long commands (agentctl update): a line per step with a check and its short result, then a summary.
// The detailed lines (say, Plan.do) go to a log instead of the terminal; warnings and failures still print in full.
// In a terminal (look.ts): a title, a spinner and progress bar on the running step (spinner.ts, on its own thread),
// warnings in amber under their step, a summary panel, a failure panel and what to do next. Elsewhere each step is one
// plain line, as a log reads best. --verbose, or AGENTLAB_VERBOSE=1, keeps the detailed output.
import { clip } from '@agentlab/core/text-rules';
import { Cause, Context, Effect, Layer } from 'effect';
import { writeSync } from 'node:fs';
import * as look from '@/core/utils/look.ts';
import { OUT, writeNow } from './util.ts';
import { errorText } from '@agentlab/platform/utils/text';

export const VERBOSE_ENV = 'AGENTLAB_VERBOSE';
export const WIDTH = 80; // every plain line fits a terminal this wide
export const LABEL = look.LABEL;
export const RETRY = 'agentctl update --resume';

export function verbose(flag: boolean, env: Record<string, string | undefined> = process.env): boolean {
  return flag || ['1', 'true', 'yes'].includes((env[VERBOSE_ENV] ?? '').toLowerCase());
}

// `✓ label   result · took`, the result cut to fit WIDTH: a step's line where it isn't a terminal.
export function line(mark: string, label: string, result: string, took = ''): string {
  const time = took ? ` · ${took}` : '';
  const room = WIDTH - 2 - LABEL - 1 - time.length;
  const short = clip(result, room);
  return `${mark} ${label.padEnd(LABEL)} ${short}${time}`.trimEnd();
}

export interface Sink {
  tty: boolean;
  write: (text: string) => void;
  columns?: () => number | undefined;
  style?: look.Style;
  animate?: boolean; // draw the running step from the spinner thread (the real terminal only)
  now?: () => number; // ms, for each step's time
}

function columns(): number | undefined {
  try {
    return process.stdout.getWindowSize()[0]; // asked each time: a resize while a command blocks is seen at once
  } catch {
    return process.stdout.columns;
  }
}

const stdout: Sink = {
  tty: Boolean(process.stdout.isTTY),
  write: (text) => writeSync(1, text),
  columns,
  animate: true,
};

const CLEAR = '\r\u001B[2K';
const SHOW_CURSOR = '\u001B[?25h';
const HIDE_CURSOR = '\u001B[?25l';

interface Running {
  id: number;
  label: string;
  started: number; // ms
  progress?: look.Progress;
  warnings: string[]; // shown under the step once it ends
}

const live: { steps: Drawing | null } = { steps: null }; // the steps drawing now

// What the running step is at: a count (images built, stacks deployed, agents healthy) or bytes (an image pull).
export function progress(p: look.Progress): void {
  live.steps?.progress(p);
}

// Ctrl-C: the running step marked, the spinner gone, the cursor back.
export function interrupted(): void {
  live.steps?.interrupt();
}

// What the terminal shows of the steps: the state of the drawing, which `Steps` hands to Effects.
class Drawing {
  private readonly sink: Sink;
  private readonly shared = new Int32Array(new SharedArrayBuffer(8)); // [lock, running step id]
  private worker: Worker | null = null;
  private next = 1;
  private running: Running | null = null;
  private failure: { label: string; error: string } | null = null;
  private readonly now: () => number;
  private last: number; // when the last step line was written: a marked step took the time since
  readonly on: boolean; // quiet: the steps print; verbose (or --json): they don't, and the details do
  readonly fancy: boolean; // a terminal: colors, bars and panels

  constructor(quiet: boolean, sink: Sink = stdout) {
    this.sink = sink;
    this.now = sink.now ?? Date.now;
    this.last = this.now();
    this.on = quiet && !OUT.json;
    this.fancy = this.on && sink.tty;
    if (!this.on) return;
    live.steps = this;
    OUT.quiet = true;
    OUT.pause = (write) => {
      this.held(write);
    };
    if (this.fancy) {
      OUT.warnLine = (msg) => {
        this.warning(msg);
      };
    }
  }

  get style(): look.Style {
    return this.sink.style ?? look.styleFor();
  }

  width(): number {
    const cols = this.sink.columns?.();
    return cols !== undefined && cols < look.MIN_WIDTH ? cols - 1 : look.width(cols);
  }

  // `$ agentctl update`, bold, above the steps.
  title(command: string): void {
    if (!this.fancy) return;
    this.held(() => {
      this.sink.write(`${look.title(this.style, command)}\n`);
    });
  }

  // The step `label` begins.
  begin(label: string): void {
    const id = this.next++;
    this.running = { id, label, started: this.now(), warnings: [] };
    this.spin(id, label);
  }

  // The step `label` ended well, with its result line.
  succeed(label: string, result: string): void {
    this.finish('ok', label, result);
  }

  // The step `label` failed; its error goes on up.
  fail(label: string, error: unknown): void {
    this.failure = { label, error: errorText(error) };
    this.finish('bad', label, 'failed');
  }

  progress(p: look.Progress): void {
    if (!this.running) return;
    this.running.progress = p;
    this.worker?.postMessage({ id: this.running.id, progress: p });
  }

  // The running step as the spinner draws it now (what tests look at).
  frame(tick = 0): string {
    const r = this.running;
    if (!r) return '';
    return look.activeLine(this.style, this.width(), tick, r.label, (this.now() - r.started) / 1000, r.progress);
  }

  // A step that didn't run its own code (what another step already did), or a warning step; notes: amber lines under.
  mark(label: string, result: string, ok = true, notes: string[] = []): void {
    this.marked(ok ? 'ok' : 'warn', label, result, notes);
  }

  // A check after the deploy that failed without undoing it (the code index): a failed line, its notes under it.
  failedCheck(label: string, result: string, notes: string[] = []): void {
    this.marked('bad', label, result, notes);
  }

  private marked(tone: look.Tone, label: string, result: string, notes: string[]): void {
    if (!this.on) return;
    const took = this.took(this.last);
    this.held(() => {
      this.sink.write(`${this.stepText(tone, label, result, took)}\n`);
      for (const n of notes) this.sink.write(this.warnText(n));
    });
  }

  // How long since `from` (ms), as the step line shows it; the next marked step counts from now.
  private took(from: number): string {
    const now = this.now();
    this.last = now;
    return look.elapsed((now - from) / 1000);
  }

  // The closing panel, then what to do next; the detailed output back on.
  done(summary: string, next: look.NextStep[] = [], tone: look.Tone = 'ok'): void {
    if (!this.on) return;
    this.stop();
    if (this.fancy) {
      const w = this.width();
      const box = look.panel(this.style, w, tone, [{ text: summary, role: `${tone}Bold`, center: true }]);
      this.sink.write(`${[...box, ...look.nextLines(this.style, w, next)].join('\n')}\n`);
    } else {
      this.sink.write(`  ${summary}\n`);
      for (const n of next) this.sink.write(`  next: ${n.what}: ${n.run}\n`);
    }
    this.release();
  }

  // The update failed: what, its last lines, where the details are and how to try again. True when the error was
  // shown here (in a panel), so the caller doesn't print it again.
  failed(error: unknown, log: string, next: look.NextStep[] = []): boolean {
    if (!this.on) return false;
    this.stop();
    if (!this.fancy) {
      this.sink.write(`  the details: ${log}\n`);
      this.release();
      return false;
    }
    const message = errorText(error);
    const { headline, lines } = look.failureOf(message);
    const w = this.width();
    const body: look.PanelLine[] = [{ text: headline, role: 'title' }];
    if (lines.length)
      body.push({ text: '' }, ...lines.map((l) => ({ text: look.cut(l, w - 6), role: 'dim' as const })));
    body.push({ text: '' }, { label: 'log', text: log }, { label: 'retry', text: RETRY, role: 'okBold' });
    const step = this.failure?.label ?? 'update';
    const box = look.panel(this.style, w, 'bad', body, `${step} failed`);
    this.sink.write(`${[...box, ...look.nextLines(this.style, w, next)].join('\n')}\n`);
    this.release();
    return true;
  }

  // Stop drawing without a summary (a failure, or the command handing over to another process).
  stop(): void {
    if (this.worker) {
      this.held(() => {
        Atomics.store(this.shared, 1, 0);
        this.sink.write(SHOW_CURSOR);
      });
    }
    this.worker?.terminate();
    this.worker = null;
  }

  interrupt(): void {
    if (this.running) this.finish('bad', this.running.label, 'interrupted');
    this.stop();
    this.release();
  }

  private release(): void {
    OUT.quiet = false;
    OUT.pause = writeNow;
    OUT.warnLine = null;
    if (live.steps === this) live.steps = null;
  }

  private stepText(tone: look.Tone, label: string, result: string, took: string): string {
    if (!this.fancy) return line({ ok: '✓', bad: '✗', warn: '!' }[tone], label, result, took);
    return look.stepLine(this.style, this.width(), tone, label, result, took);
  }

  private warnText(msg: string): string {
    if (!this.fancy) return `  ! ${msg}\n`; // a log: one line, no color
    return `${look.warnLines(this.style, this.width(), msg).join('\n')}\n`;
  }

  // A warning in a terminal: under the running step once it ends, else at once (under the step that just ended).
  note(msg: string): void {
    if (this.fancy) this.warning(msg);
  }

  private warning(msg: string): void {
    if (this.running) this.running.warnings.push(msg);
    else {
      this.held(() => {
        this.sink.write(this.warnText(msg));
      });
    }
  }

  private spin(id: number, label: string): void {
    if (!this.fancy || !this.sink.animate) return;
    if (!this.worker) {
      this.held(() => {
        this.sink.write(HIDE_CURSOR);
      });
      process.once('exit', () => {
        writeSync(1, SHOW_CURSOR);
      });
      this.worker = Effect.runSync(Effect.sync(() => new Worker(new URL('spinner.ts', import.meta.url).href)));
      this.worker.unref();
      this.worker.postMessage({ shared: this.shared.buffer, style: this.style });
    }
    this.worker.postMessage({ id, label, started: Date.now() });
    Atomics.store(this.shared, 1, id);
  }

  private finish(tone: look.Tone, label: string, result: string): void {
    const warnings = this.running?.warnings ?? [];
    const took = this.took(this.running?.started ?? this.last);
    this.running = null;
    this.held(() => {
      Atomics.store(this.shared, 1, 0);
      this.sink.write(`${this.stepText(tone, label, result, took)}\n${warnings.map((w) => this.warnText(w)).join('')}`);
    });
  }

  // Write with the spinner kept off the line: take the lock from it, clear its frame, write, give the lock back.
  private held(write: () => void): void {
    if (!this.worker) {
      write();
      return;
    }
    while (Atomics.compareExchange(this.shared, 0, 0, 1) !== 0) Atomics.wait(this.shared, 0, 1, 5);
    try {
      this.sink.write(CLEAR);
      write();
    } finally {
      Atomics.store(this.shared, 0, 0);
    }
  }
}

export interface StepsApi {
  readonly on: boolean; // quiet: the steps print; verbose (or --json): they don't, and the details do
  readonly fancy: boolean; // a terminal: colors, bars and panels
  readonly style: look.Style;
  width(): number;
  // `$ agentctl update`, bold, above the steps
  title(command: string): Effect.Effect<void>;
  // run `effect` as the step `label`; its result line from what it returns; a failure marks the step and goes on up
  run<A, E, R>(label: string, effect: Effect.Effect<A, E, R>, result: (value: A) => string): Effect.Effect<A, E, R>;
  progress(p: look.Progress): Effect.Effect<void>;
  // the running step as the spinner draws it now (what tests look at)
  frame(tick?: number): string;
  // a step that didn't run its own code (what another step already did), or a warning step; notes: amber lines under
  mark(label: string, result: string, ok?: boolean, notes?: string[]): Effect.Effect<void>;
  // a check after the deploy that failed without undoing it (the code index): a failed line, its notes under it
  failedCheck(label: string, result: string, notes?: string[]): Effect.Effect<void>;
  // the closing panel, then what to do next; the detailed output back on
  done(summary: string, next?: look.NextStep[], tone?: look.Tone): Effect.Effect<void>;
  // the update failed: what, its last lines, where the details are and how to try again; true when the error was shown
  // here (in a panel), so the caller doesn't print it again
  failed(error: unknown, log: string, next?: look.NextStep[]): Effect.Effect<boolean>;
  // stop drawing without a summary (a failure, or the command handing over to another process)
  stop: Effect.Effect<void>;
  interrupt: Effect.Effect<void>;
  // a warning in a terminal: under the running step once it ends, else at once
  note(msg: string): Effect.Effect<void>;
}

export class Steps extends Context.Service<Steps, StepsApi>()('agentlab/Steps') {
  // `quiet`: the update's own steps print instead of the detailed lines
  static make(quiet: boolean, sink: Sink = stdout): StepsApi {
    const d = new Drawing(quiet, sink);
    return {
      on: d.on,
      fancy: d.fancy,
      get style() {
        return d.style;
      },
      width: () => d.width(),
      title: (command) =>
        Effect.sync(() => {
          d.title(command);
        }),
      run: (label, effect, result) =>
        d.on
          ? Effect.suspend(() => {
              d.begin(label);
              return effect.pipe(
                Effect.tapCause((cause) =>
                  Effect.sync(() => {
                    d.fail(label, Cause.squash(cause));
                  }),
                ),
                Effect.tap((value) =>
                  Effect.sync(() => {
                    d.succeed(label, result(value));
                  }),
                ),
              );
            })
          : effect,
      progress: (p) =>
        Effect.sync(() => {
          progress(p); // the steps drawing now, whichever Steps the caller holds
        }),
      frame: (tick = 0) => d.frame(tick),
      mark: (label, result, ok = true, notes = []) =>
        Effect.sync(() => {
          d.mark(label, result, ok, notes);
        }),
      failedCheck: (label, result, notes = []) =>
        Effect.sync(() => {
          d.failedCheck(label, result, notes);
        }),
      done: (summary, next = [], tone = 'ok') =>
        Effect.sync(() => {
          d.done(summary, next, tone);
        }),
      failed: (error, log, next = []) => Effect.sync(() => d.failed(error, log, next)),
      stop: Effect.sync(() => {
        d.stop();
      }),
      interrupt: Effect.sync(() => {
        d.interrupt();
      }),
      note: (msg) =>
        Effect.sync(() => {
          d.note(msg);
        }),
    };
  }

  // the steps of one command, over the terminal (or `sink`)
  static layerFor = (quiet: boolean, sink?: Sink): Layer.Layer<Steps> =>
    Layer.sync(Steps, () => Steps.make(quiet, sink));

  // no steps drawn: what a command that is not the update runs on
  static layer: Layer.Layer<Steps> = Steps.layerFor(false);
}
