// A fake GOWA for tests (tests/fake_gowa.py): the fetch the WhatsApp transport reaches its bridge with, recording every
// request and answering like the real one (checked against the v10.0.1 image: {code, message, results}), and the
// signed webhook events GOWA would post.
import { createHmac } from 'node:crypto';
import type { Json } from '../contract.ts';
import type { MakeFakeChannel } from '../testing.ts';
import { WhatsappTransport } from './transport.ts';

export const OWNER_NUMBER = '491700000001';
export const OWNER = `${OWNER_NUMBER}@s.whatsapp.net`; // the linked account: the owner
export const OWNER_LID = '123456789012345@lid';
export const SECRET = 'f'.repeat(64); // the webhook key in the test secrets
export const GROUP = '120363000000000001@g.us';
export const FRIEND = '491700000002@s.whatsapp.net';
export const OMAR = '491700000003@s.whatsapp.net'; // a saved contact who never wrote to the companion
export const PNG = new Uint8Array([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  ...new TextEncoder().encode('fake'),
]);

export const OMAR_LID = '223456789012345@lid'; // the same contact as OMAR, as GOWA lists them twice
export const LINA = '323456789012345@lid'; // a contact GOWA knows only by a LID
// GOWA's /user/my/contacts as seen live: {results: {data: [{jid, name}]}}, with @lid entries, some of them unnamed
const CONTACTS: Json[] = [
  { jid: FRIEND, name: 'Alex Rivera' },
  { jid: OMAR, name: 'Omar Hejazi' },
  { jid: OMAR_LID, name: 'Omar Hejazi' },
  { jid: LINA, name: 'Lina Park' },
  { jid: '423456789012345@lid', name: '' },
  { jid: '491700000004@s.whatsapp.net', name: 'Sara Khan' },
  { jid: '491700000005@s.whatsapp.net', name: 'Sara Ahmed' },
];

// One request: its route, and its JSON body, multipart fields ({field: value}, files as 'file:<name>') or query.
export interface Call {
  method: string;
  path: string;
  body: Json;
}

function answer(results: unknown = null, status = 200, message = 'Success', code = 'SUCCESS'): Response {
  const body = { code, message, ...(results ? { results } : {}) };
  return Response.json(body, { status });
}

// `fail[route prefix]` is a list of [status, message] answered in turn; `duringSend` runs inside a /send/ call, before
// it answers (an early echo); `loginAfter`: the number of status reads after which it is logged in again (a session
// restored after a restart).
export class FakeGOWA {
  calls: Call[] = [];
  fail: Record<string, [number, string][]> = {};
  readonly device: string; // the one device it serves, named as its transport's context id
  devices: Set<string>;
  loggedIn = true;
  connected = true;
  history: Record<string, Json[]> = {}; // chat -> [MessageInfo] for /chat/<jid>/messages
  media: Record<string, string | null> = {}; // message id -> where /message/<id>/download saved it (null: no media)
  groups: Json[] = [{ JID: GROUP, Name: 'Team' }];
  contacts: Json[] = [...CONTACTS]; // the owner's saved contacts for /user/my/contacts
  duringSend: ((mid: string) => void) | null = null;
  loginAfter: number | null = null;
  due: [(arg: string) => Promise<void>, string][] = []; // what the transport asked to run later, run by the test
  private n = 0;

  constructor(device = 'leafy') {
    this.device = device;
    this.devices = new Set([device]);
  }

  fetch = (input: string, init: RequestInit = {}): Promise<Response> => Promise.resolve(this.respond(input, init));

  private respond(input: string, init: RequestInit): Response {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const query = Object.fromEntries(url.searchParams);
    let body: Json | null = null;
    if (typeof init.body === 'string') body = JSON.parse(init.body) as Json;
    else if (init.body instanceof FormData) {
      const fields: Json = {};
      init.body.forEach((v, k) => {
        fields[k] = typeof v === 'string' ? v : `file:${v.name}`;
      });
      body = fields;
    }
    this.calls.push({ method, path: url.pathname, body: body ?? query });
    for (const [prefix, queue] of Object.entries(this.fail)) {
      const next = url.pathname.startsWith(prefix) ? queue.shift() : undefined;
      if (next) return answer(null, next[0], next[1], 'ERROR');
    }
    return this.route(method, decodeURIComponent(url.pathname), body);
  }

  private route(method: string, path: string, body: Json | null): Response {
    if (path.startsWith('/statics/')) return new Response(PNG, { status: 200 });
    if (path === '/devices' && method === 'GET')
      return answer({
        data: [...this.devices].sort().map((d) => ({ id: d, state: 'disconnected' })),
        pagination: { limit: 0, offset: 0, total: this.devices.size },
      });
    if (path === '/devices') {
      const id = String(body?.['device_id']);
      // as GOWA 10: making a device it has is refused
      if (this.devices.has(id)) return answer(null, 500, `device ${id} already exists`, 'INTERNAL_SERVER_ERROR');
      this.devices.add(id);
      return answer({ id });
    }
    // as GOWA 10: a device's own routes name it in the path, and an unknown one is a 404
    const own = /^\/devices\/([^/]+)(\/.+)$/.exec(path);
    if (own) {
      const [, id = '', rest] = own;
      if (!this.devices.has(id)) return answer(null, 404, 'device not found', 'NOT_FOUND');
      if (rest === '/status') {
        if (this.loginAfter !== null) {
          this.loginAfter -= 1;
          this.loggedIn = this.loginAfter < 0;
        }
        const jid = this.loggedIn ? `${OWNER_NUMBER}:7@s.whatsapp.net` : '';
        return answer({ device_id: id, is_connected: this.connected, is_logged_in: this.loggedIn, jid });
      }
      if (rest === '/login') {
        if (this.loggedIn) return answer(null, 400, 'you are already logged in.');
        return answer({ qr_link: 'http://whatsapp:3000/statics/qrcode/scan-qr-1.png', qr_duration: 30 });
      }
      // as GOWA 10: the phone goes in a JSON body; a GET is not this route
      if (rest === '/login/code' && method === 'POST' && body?.['phone']) return answer({ pair_code: 'ABCD-EFGH' });
      if (rest === '/login/code') return answer(null, 405, 'Method Not Allowed');
    }
    // every other route names the device in X-Device-Id, and an unknown one is a 500
    if (!this.devices.has(this.device))
      return answer(null, 500, `device ${this.device} not found`, 'INTERNAL_SERVER_ERROR');
    if (path.startsWith('/send/')) {
      this.n += 1;
      const mid = `3EB0${String(this.n).padStart(12, '0')}`;
      const hook = this.duringSend;
      if (hook) {
        this.duringSend = null;
        hook(mid);
      }
      return answer({ message_id: mid, status: 'sent' });
    }
    if (path.startsWith('/message/') && path.endsWith('/download')) {
      const id = path.split('/')[2] ?? '';
      const saved = id in this.media ? this.media[id] : 'statics/media/photo.jpg';
      if (saved === null)
        return answer(null, 500, `message ${id} does not contain downloadable media`, 'INTERNAL_SERVER_ERROR');
      return answer({ message_id: id, file_path: saved });
    }
    if (path.startsWith('/message/')) return answer({ message_id: path.split('/')[2], status: 'done' });
    if (path.startsWith('/chat/')) return answer({ data: this.history[path.split('/')[2] ?? ''] ?? [] });
    if (path === '/user/my/groups') return answer({ data: this.groups });
    if (path === '/user/my/contacts') return answer({ data: this.contacts });
    return answer(null, 404, `no route ${path}`);
  }

  // Every send and change request: [path, body], optionally to one chat.
  sends(chat?: string): [string, Json][] {
    return this.calls
      .filter(
        (c) =>
          (c.path.startsWith('/send/') || c.path.startsWith('/message/')) &&
          !c.path.endsWith('/download') &&
          (chat === undefined || c.body['phone'] === chat),
      )
      .map((c) => [c.path, c.body]);
  }

  of(path: string): Json[] {
    return this.calls.filter((c) => c.path === path).map((c) => c.body);
  }

  reset(): void {
    this.calls = [];
    this.fail = {};
    this.devices = new Set([this.device]);
    this.loggedIn = true;
    this.connected = true;
    this.history = {};
    this.media = {};
    this.groups = [{ JID: GROUP, Name: 'Team' }];
    this.contacts = [...CONTACTS];
    this.duringSend = null;
    this.loginAfter = null;
    this.due = [];
  }
}

let counter = 0;

// A `message` event's payload as GOWA builds it (event_message.go buildEventPayload).
export function payload(text: string, opts: { chat?: string; fromMe?: boolean; sender?: string } & Json = {}): Json {
  const { chat = OWNER, fromMe = true, sender, ...extra } = opts;
  counter += 1;
  return {
    id: `ABCD${String(counter).padStart(8, '0')}`,
    timestamp: '2026-12-02T05:03:10Z',
    is_from_me: fromMe,
    chat_id: chat,
    from: sender ?? (fromMe ? OWNER : FRIEND),
    from_name: fromMe ? 'Sam' : 'Alex',
    body: text,
    ...extra,
  };
}

export function event(kind: string, p: Json): Json {
  return { event: kind, device_id: `${OWNER_NUMBER}:7@s.whatsapp.net`, session_id: 'leafy', payload: p };
}

export function signature(body: string | Uint8Array, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

// The contract suite's WhatsApp: GOWA faked with the owner's phone linked as this channel's device, their self chat.
export const fakeChannel: MakeFakeChannel = async (ctx) => {
  const gowa = new FakeGOWA(ctx.id);
  const transport = new WhatsappTransport(ctx, { fetcher: gowa.fetch, sleep: async () => {} });
  transport.schedule = () => {};
  await transport.connect();
  return {
    transport,
    ownerChat: OWNER,
    ownerWrites: (text) => transport.handleEvent(event('message', payload(`/${ctx.id} ${text}`))),
    sent: () => gowa.sends().map(([, body]) => (typeof body['message'] === 'string' ? body['message'] : '')),
  };
};
