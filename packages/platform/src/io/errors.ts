// How the platform's I/O fails, as tagged errors: what was being done, to what, and the error that caused it. The plain
// facades over these (edge.ts) throw `cause` itself, so a caller that checks an error's code or class sees what it always saw.
import { Data } from 'effect';
import { errorText } from '../utils/text.ts';

export class FsError extends Data.TaggedError('FsError')<{ op: string; path: string; cause: unknown }> {
  override get message(): string {
    return `${this.op} ${this.path}: ${errorText(this.cause)}`;
  }
}

export class FetchError extends Data.TaggedError('FetchError')<{ url: string; cause: unknown }> {
  override get message(): string {
    return `fetch ${this.url}: ${errorText(this.cause)}`;
  }
}

export class SqliteError extends Data.TaggedError('SqliteError')<{ op: string; path: string; cause: unknown }> {
  override get message(): string {
    return `${this.op} ${this.path}: ${errorText(this.cause)}`;
  }
}

export class SpawnError extends Data.TaggedError('SpawnError')<{ argv: readonly string[]; cause: unknown }> {
  override get message(): string {
    return `${this.argv.join(' ')}: ${errorText(this.cause)}`;
  }
}

export class ListenError extends Data.TaggedError('ListenError')<{ port: number | string; cause: unknown }> {
  override get message(): string {
    return `listen on ${this.port}: ${errorText(this.cause)}`;
  }
}

export class QueueError extends Data.TaggedError('QueueError')<{ queue: string; cause: unknown }> {
  override get message(): string {
    return `queue ${this.queue}: ${errorText(this.cause)}`;
  }
}
