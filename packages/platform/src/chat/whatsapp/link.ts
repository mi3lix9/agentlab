// WhatsApp's raw connection: GOWA (go-whatsapp-web-multidevice, a linked device of the owner's number) over its REST
// API as one device, its statics, and the signature of its webhook. Only the routes in ENDPOINTS are ever called (no
// polls, scheduled sends, group changes, receipts or presence; contacts and groups are only read). No handling: who may call it, where it may write and what it
// answers is the transport's (the companion's).
import { createHmac } from 'node:crypto';
import { basename } from 'node:path';
import { sameKey } from '../../auth/index.ts';
import { fetched } from '../../io/http.ts';
import { asRecord as rec, asScalarString as str } from '../../utils/json.ts';
import { errorText } from '../../utils/text.ts';
import { SECOND_MS } from '../../utils/time.ts';

type Json = Record<string, unknown>;
export type Files = Record<string, [name: string, data: Uint8Array]>;
export type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

export const BASE = 'http://whatsapp:3000'; // GOWA, on a network only its owner process shares with it
export const TIMEOUT_MS = 30 * SECOND_MS;
export const ENDPOINTS: ReadonlySet<string> = new Set([
  'GET /devices/{device}/status',
  'GET /devices/{device}/login',
  'POST /devices/{device}/login/code',
  'GET /devices',
  'POST /devices',
  'GET /user/my/groups',
  'GET /user/my/contacts',
  'GET /chat/{chat}/messages',
  'GET /message/{id}/download',
  'POST /send/message',
  'POST /send/image',
  'POST /send/video',
  'POST /send/file',
  'POST /message/{id}/update',
  'POST /message/{id}/revoke',
  'POST /message/{id}/reaction',
]);

export class WhatsAppError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'WhatsAppError';
    this.status = status;
  }
}

export interface GowaOptions {
  device: string; // GOWA serves several devices: this connection's
  env: () => string; // whatsapp-gowa.env, the file GOWA reads as its .env
  base?: string;
  fetcher?: Fetcher;
}

function why(error: unknown): string {
  return errorText(error);
}

export class GowaLink {
  readonly device: string;
  private readonly env: () => string;
  private readonly base: string;
  private readonly fetcher: Fetcher;
  private keyCache: Record<string, string> | null = null;

  constructor(opts: GowaOptions) {
    this.device = opts.device;
    this.env = opts.env;
    this.base = opts.base ?? BASE;
    this.fetcher = opts.fetcher ?? fetched;
  }

  // The keys are read again on next use.
  forget(): void {
    this.keyCache = null;
  }

  // APP_BASIC_AUTH (user:password) and WHATSAPP_WEBHOOK_SECRET.
  private keys(): Record<string, string> {
    if (!this.keyCache) {
      const out: Record<string, string> = {};
      for (const line of this.env().split('\n')) {
        const at = line.indexOf('=');
        const [k, v] = at < 0 ? [line, ''] : [line.slice(0, at), line.slice(at + 1)];
        out[k.trim()] = v.trim();
      }
      this.keyCache = out;
    }
    return this.keyCache;
  }

  // One request to GOWA as the device: [status, body]. Throws when GOWA doesn't answer.
  private async http(method: string, path: string, body?: string | FormData): Promise<[number, Uint8Array]> {
    const auth = Buffer.from(this.keys()['APP_BASIC_AUTH'] ?? '').toString('base64');
    const headers: Record<string, string> = { Authorization: `Basic ${auth}` };
    if (typeof body === 'string') headers['Content-Type'] = 'application/json';
    // GOWA refuses any request naming a device it doesn't have yet (with a 500)
    if (!path.startsWith('/devices')) headers['X-Device-Id'] = this.device;
    const res = await this.fetcher(this.base + path, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return [res.status, new Uint8Array(await res.arrayBuffer())];
  }

  // One of ENDPOINTS -> its `results`; ids fill the route's {placeholders} ({device} is this connection's). Throws
  // WhatsAppError with GOWA's own message (status 0: GOWA didn't answer, or the route is not one of ENDPOINTS).
  async call(
    method: string,
    route: string,
    opts: { query?: Json; body?: Json; files?: Files; ids?: Record<string, string> } = {},
  ): Promise<Json> {
    if (!ENDPOINTS.has(`${method} ${route}`))
      throw new WhatsAppError(0, `${method} ${route} is not a route the companion uses`);
    const ids: Record<string, string> = { device: this.device, ...opts.ids };
    let path = route.replace(/\{(\w+)\}/g, (_m, k: string) => encodeURIComponent(ids[k] ?? '').replaceAll('%40', '@'));
    if (opts.query)
      path += `?${new URLSearchParams(Object.entries(opts.query).map(([k, v]): [string, string] => [k, str(v)])).toString()}`;
    let data: string | FormData | undefined;
    if (opts.files) {
      const form = new FormData();
      for (const [k, v] of Object.entries(opts.body ?? {})) form.append(k, str(v));
      for (const [k, [fname, bytes]] of Object.entries(opts.files))
        form.append(k, new Blob([bytes], { type: 'application/octet-stream' }), fname.replace(/["\r\n]/g, '_'));
      data = form;
    } else if (opts.body !== undefined) data = JSON.stringify(opts.body);
    let status: number;
    let raw: Uint8Array;
    try {
      [status, raw] = await this.http(method, path, data);
    } catch (error) {
      throw new WhatsAppError(0, `its WhatsApp bridge isn't answering (${why(error)})`);
    }
    const text = new TextDecoder().decode(raw);
    let answer: Json;
    try {
      answer = rec(JSON.parse(text || '{}'));
    } catch {
      answer = { message: text.slice(0, 200) };
    }
    if (status < 200 || status >= 300) throw new WhatsAppError(status, str(answer['message']) || `HTTP ${status}`);
    const results = answer['results'];
    return results && typeof results === 'object' ? (results as Json) : {};
  }

  // A file GOWA serves from its statics (a QR code, a downloaded attachment).
  async staticFile(path: string): Promise<Uint8Array> {
    if (!path.startsWith('/statics/')) throw new WhatsAppError(0, `not a file of the bridge: ${path.slice(0, 80)}`);
    let status: number;
    let data: Uint8Array;
    try {
      [status, data] = await this.http('GET', path);
    } catch (error) {
      throw new WhatsAppError(0, `its WhatsApp bridge isn't answering (${why(error)})`);
    }
    if (status !== 200) throw new WhatsAppError(status, `the bridge has no ${basename(path)}`);
    return data;
  }

  // Is X-Hub-Signature-256 GOWA's HMAC-SHA256 of the raw body with the shared webhook secret?
  signed(body: Uint8Array | string, header: string): boolean {
    const key = this.keys()['WHATSAPP_WEBHOOK_SECRET'] ?? '';
    if (!key) return false;
    return sameKey(header.trim(), `sha256=${createHmac('sha256', key).update(body).digest('hex')}`);
  }

  // GOWA serves several devices: create this one once; true when it was just created.
  async ensureDevice(): Promise<boolean> {
    const devices = await this.call('GET', '/devices');
    // GOWA 10 lists them under `data` (beside `pagination`); GOWA 9 answered the list itself
    const rows = Array.isArray(devices) ? devices : rec(devices)['data'];
    const list = Array.isArray(rows) ? rows.map(rec) : [];
    if (list.some((d) => d['id'] === this.device)) return false;
    await this.call('POST', '/devices', { body: { device_id: this.device } });
    return true;
  }
}
