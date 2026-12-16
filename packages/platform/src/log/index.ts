// One line per event in every service: '<ISO time> <service> <level> <message>' on stderr.
import { initLogger } from 'evlog';

export type Level = 'info' | 'warn' | 'error';

export interface Logger {
  info(...parts: unknown[]): void;
  warn(...parts: unknown[]): void;
  error(...parts: unknown[]): void;
}

function text(part: unknown): string {
  if (typeof part === 'string') return part;
  if (part instanceof Error) return `${part.name}: ${part.message}`;
  // JSON has no form for these
  if (part === undefined) return 'undefined';
  if (typeof part === 'function') return `[function ${part.name}]`;
  if (typeof part === 'symbol') return part.toString();
  if (typeof part === 'bigint') return `${part.toString()}n`;
  try {
    return JSON.stringify(part);
  } catch {
    return '[unserializable]'; // a cycle
  }
}

export function line(service: string, level: Level, parts: unknown[], at = new Date()): string {
  return `${at.toISOString()} ${service} ${level} ${parts.map(text).join(' ')}`;
}

export function logger(service: string, write: (line: string) => void = (l) => process.stderr.write(`${l}\n`)): Logger {
  return {
    info: (...parts) => {
      write(line(service, 'info', parts));
    },
    warn: (...parts) => {
      write(line(service, 'warn', parts));
    },
    error: (...parts) => {
      write(line(service, 'error', parts));
    },
  };
}

// A failure is logged when its error changes, not on every repeat; the first success after one says so.
export class Failing {
  private readonly last = new Map<string, string>();
  private readonly log: Logger;

  constructor(log: Logger) {
    this.log = log;
  }

  failed(label: string, error: unknown): void {
    const why = text(error);
    if (this.last.get(label) === why) return;
    this.last.set(label, why);
    this.log.error(`${label} failed:`, why.slice(0, 300));
    if (error instanceof Error && error.stack) this.log.error(error.stack);
  }

  worked(label: string): void {
    if (this.last.delete(label)) this.log.info(`${label} works again`);
  }
}

// Once, at a service's start, for its evlog wide events (one per request, job or step): pretty in a terminal (dev), one
// JSON line per event otherwise. `quietInTerminal` (a CLI that says what happened in its own words): nothing in a
// terminal, and one JSON line per event on stderr elsewhere (under systemd, the journal's).
export function initWideEvents(service: string, { quietInTerminal = false } = {}): void {
  if (!quietInTerminal) {
    initLogger({ env: { service }, pretty: process.stderr.isTTY });
    return;
  }
  const quiet = process.stderr.isTTY;
  initLogger({
    env: { service },
    silent: true,
    drain: ({ event }) => {
      if (!quiet) process.stderr.write(`${JSON.stringify(event)}\n`);
    },
  });
}
