// Discord's raw connection: discord.js's gateway (dispatch packets in, its up/down state) and its REST client with the
// bot token, in Discord's own JSON. No handling: what a packet means and what to answer is the transport's (the
// companion's).
import type { Client } from 'discord.js';

type Json = Record<string, unknown>;

export interface Call {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  route: string; // '/channels/1/messages'
  body?: Json;
  query?: Record<string, string>;
  files?: { name: string; data: Uint8Array }[];
}
export interface Packet {
  t: string;
  d: Json;
}
// Discord as the transport sees it: discord.js's gateway and REST client (DiscordJs), or a test's fake.
export interface Link {
  call(c: Call): Promise<unknown>;
  onPacket(fn: (p: Packet) => void): void;
  onState(fn: (up: boolean, why: string) => void): void;
  login(token: string): Promise<void>;
  destroy(): Promise<void>;
}

export class DiscordError extends Error {
  readonly status: number;
  readonly code: number;
  constructor(message: string, status = 0, code = 0) {
    super(message);
    this.name = 'DiscordError';
    this.status = status;
    this.code = code;
  }
}

// discord.js, loaded when first used: the gateway with the intents the bot needs (Guilds, GuildMessages, DirectMessages
// and the privileged MessageContent; no reaction or member events are read), its REST client with the bot token.
export class DiscordJs implements Link {
  private client: Client | null = null;
  private readonly packets: ((p: Packet) => void)[] = [];
  private readonly states: ((up: boolean, why: string) => void)[] = [];

  private readonly token: () => string;

  constructor(token: () => string) {
    this.token = token;
  }

  private async boot(): Promise<Client> {
    if (this.client) return this.client;
    const { Client, Events, GatewayIntentBits, Partials } = await import('discord.js');
    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
      ],
      partials: [Partials.Channel, Partials.Message],
    });
    client.rest.setToken(this.token());
    client.on(Events.Raw, (packet: { t: string | null; d: unknown }) => {
      if (packet.t && typeof packet.d === 'object')
        for (const fn of this.packets) fn({ t: packet.t, d: packet.d as Json });
    });
    client.on(Events.ClientReady, () => {
      this.state(true, '');
    });
    client.on(Events.ShardResume, () => {
      this.state(true, '');
    });
    client.on(Events.ShardDisconnect, (event) => {
      this.state(false, `closed (${event.code})`);
    });
    client.on(Events.ShardError, (error) => {
      this.state(false, error.message);
    });
    this.client = client;
    return client;
  }

  async call(c: Call): Promise<unknown> {
    const { rest } = await this.boot();
    const opts = {
      ...(c.body ? { body: c.body } : {}),
      ...(c.query ? { query: new URLSearchParams(c.query) } : {}),
      ...(c.files ? { files: c.files.map((f) => ({ name: f.name, data: f.data })) } : {}),
    };
    switch (c.method) {
      case 'GET':
        return rest.get(c.route as `/${string}`, opts);
      case 'POST':
        return rest.post(c.route as `/${string}`, opts);
      case 'PUT':
        return rest.put(c.route as `/${string}`, opts);
      case 'PATCH':
        return rest.patch(c.route as `/${string}`, opts);
      case 'DELETE':
        return rest.delete(c.route as `/${string}`, opts);
    }
  }

  onPacket(fn: (p: Packet) => void): void {
    this.packets.push(fn);
  }

  onState(fn: (up: boolean, why: string) => void): void {
    this.states.push(fn);
  }

  private state(up: boolean, why: string): void {
    for (const fn of this.states) fn(up, why);
  }

  async login(token: string): Promise<void> {
    await (await this.boot()).login(token);
  }

  async destroy(): Promise<void> {
    await this.client?.destroy();
    this.client = null;
  }
}
