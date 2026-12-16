// Pairing a computer: its code, its first record, the strikes that slow a guesser down and the sheet's page.
import { randomBytes, randomInt } from 'node:crypto';
import { COMPUTER_STALE_MS, mcpPath } from '@agentlab/core/local-rules';
import type { ComputerPage } from '@agentlab/core/hub-computer';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import type { Stored } from '@/features/computers/schema.ts';

const MAX_STRIKES = 10; // wrong codes or tokens, all together, within a minute
const STRIKE_WINDOW_MS = MINUTE_MS;

// no letters or digits that read alike (0 O 1 I): the code is typed or read aloud as well as pasted
const ABC = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function pairingCode(): string {
  const pick = () => Array.from({ length: 4 }, () => ABC[randomInt(ABC.length)]).join('');
  return `${pick()}-${pick()}`;
}

// An agent's first computer record: its id and token stay as long as the agent keeps it, so pairing again never changes
// the connector.
export function newComputer(agent: string): Stored {
  return {
    id: randomBytes(8).toString('hex'),
    agent,
    paired: false,
    name: '',
    token: randomBytes(32).toString('hex'),
    url: '',
    seenMs: 0,
    why: '',
    pairing: null,
  };
}

export class Strikes {
  private times: number[] = [];
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  add(): void {
    this.times.push(this.now());
  }

  throttled(): boolean {
    const from = this.now() - STRIKE_WINDOW_MS;
    this.times = this.times.filter((t) => t > from);
    return this.times.length >= MAX_STRIKES;
  }
}

export function pageOf(c: Stored | undefined, relay: string, now: number): ComputerPage {
  const online = c?.paired && now - c.seenMs <= COMPUTER_STALE_MS && c.url !== '';
  return {
    relay,
    pairing: c?.pairing ?? null,
    computer: c?.paired
      ? {
          name: c.name,
          address: `${relay}${mcpPath(c.id)}`,
          token: c.token,
          online: Boolean(online),
          seenMs: c.seenMs || null,
          why: c.why,
        }
      : null,
  };
}
