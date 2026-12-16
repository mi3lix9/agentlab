// Telegram's raw connection: the Bot API over HTTPS with the bot token (flood control waited out), file bytes, and the
// long poll's getUpdates. No handling: what an update means and what to answer is the transport's (the companion's).
import { randomUUID } from 'node:crypto';
import { fetched } from '../../io/http.ts';
import { pause } from '../../io/time.ts';
import type { Logger } from '../../log/index.ts';
import { asRecord as rec, asString as str } from '../../utils/json.ts';
import { errorText } from '../../utils/text.ts';
import { MINUTE_MS, SECOND_MS } from '../../utils/time.ts';

export const API = 'https://api.telegram.org';
export const POLL_MS = 50 * SECOND_MS; // a getUpdates long poll

type Json = Record<string, unknown>;

export class TelegramError extends Error {
  readonly method: string;
  readonly code: number;
  readonly description: string;
  readonly retryAfterMs: number;

  constructor(method: string, code: number, description: string, retryAfterMs = 0) {
    super(`${method}: ${description}`);
    this.name = 'TelegramError';
    this.method = method;
    this.code = code;
    this.description = description;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface CallOptions {
  files?: Record<string, readonly [name: string, data: Uint8Array]>; // sent as multipart/form-data
  timeoutMs?: number;
  wait?: boolean; // false: raise on flood control instead of sleeping (calls made while ingesting updates)
}
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export interface TelegramLinkOptions {
  token: () => string; // read when first needed (a missing file fails the call, not the start)
  log: Logger;
  api?: string;
  fetch?: Fetcher;
  sleep?: (ms: number) => Promise<void>;
}

function multipart(params: Json, files: NonNullable<CallOptions['files']>): [Uint8Array, string] {
  const boundary = randomUUID().replaceAll('-', '');
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const [k, v] of Object.entries(params)) {
    const val = typeof v === 'string' ? v : JSON.stringify(v);
    parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${val}\r\n`));
  }
  for (const [k, [fname, data]] of Object.entries(files)) {
    const safe = fname.replace(/["\r\n]/g, '_');
    parts.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"; filename="${safe}"\r\n` +
          'Content-Type: application/octet-stream\r\n\r\n',
      ),
      data,
      enc.encode('\r\n'),
    );
  }
  parts.push(enc.encode(`--${boundary}--\r\n`));
  return [Buffer.concat(parts), `multipart/form-data; boundary=${boundary}`];
}

export class TelegramLink {
  private readonly token: () => string;
  private readonly log: Logger;
  private readonly api: string;
  private readonly http: Fetcher;
  private readonly sleep: (ms: number) => Promise<void>;
  private abort = new AbortController();

  constructor(opts: TelegramLinkOptions) {
    this.token = opts.token;
    this.log = opts.log;
    this.api = opts.api ?? API;
    this.http = opts.fetch ?? fetched;
    this.sleep = opts.sleep ?? pause;
  }

  // Text for a log line or an error, never holding the bot token.
  scrub(text: unknown): string {
    let s = errorText(text);
    try {
      s = s.replaceAll(this.token(), '<token>');
    } catch {
      // no token file: nothing to hide
    }
    return s.replace(/bot\d+:[\w-]+/g, 'bot<token>');
  }

  // Calls in flight end now (close); open() lets new ones through again (serve).
  stop(): void {
    this.abort.abort();
  }

  open(): void {
    this.abort = new AbortController();
  }

  // One Bot API request; resolves to its `result`, throws TelegramError. Flood control (429) is waited out and retried
  // (up to a minute, three times) unless opts.wait is false.
  async call(method: string, params: Json = {}, opts: CallOptions = {}): Promise<unknown> {
    const url = `${this.api}/bot${this.token()}/${method}`;
    const wait = opts.wait ?? true;
    for (let attempt = 0; attempt < 4; attempt++) {
      const [data, ctype] = opts.files ? multipart(params, opts.files) : [JSON.stringify(params), 'application/json'];
      let body: Json;
      try {
        const res = await this.http(url, {
          method: 'POST',
          body: data,
          headers: { 'Content-Type': ctype },
          signal: AbortSignal.any([AbortSignal.timeout(opts.timeoutMs ?? 30 * SECOND_MS), this.abort.signal]),
        });
        if (res.ok) body = rec(await res.json());
        else {
          const text = await res.text();
          try {
            body = rec(JSON.parse(text));
          } catch {
            body = { ok: false, error_code: res.status, description: `HTTP ${res.status}` };
          }
        }
      } catch (error) {
        throw new TelegramError(method, 0, this.scrub(error));
      }
      if (body['ok']) return body['result'];
      const retry = (Number(rec(body['parameters'])['retry_after'] ?? 0) || 0) * SECOND_MS; // Telegram says seconds
      if (body['error_code'] === 429 && wait && attempt < 3 && retry <= MINUTE_MS) {
        this.log.warn(`telegram ${method}: flood control, waiting ${retry / SECOND_MS} s`);
        await this.sleep(retry + SECOND_MS / 2);
        continue;
      }
      throw new TelegramError(
        method,
        Number(body['error_code'] ?? 0) || 0,
        this.scrub(str(body['description'])),
        retry,
      );
    }
    throw new TelegramError(method, 429, 'too many requests');
  }

  // The bytes of a getFile path. The URL carries the token: never log it.
  async fetchBytes(filePath: string): Promise<Uint8Array> {
    const res = await this.http(`${this.api}/file/bot${this.token()}/${filePath}`, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`HTTP Error ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}
