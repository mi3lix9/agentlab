// IPv4 and IPv6 networks: reading `10.0.0.0/8`, printing it back, and whether one lies inside another.

// An IPv4 or IPv6 network: its version, its first address as a bigint and its prefix length.
export interface Net {
  v: 4 | 6;
  base: bigint;
  prefix: number;
}

function parseIp(text: string): [4 | 6, bigint] | null {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(text)) {
    const parts = text.split('.').map(Number);
    if (parts.some((p) => p > 255)) return null;
    return [4, parts.reduce((acc, p) => (acc << 8n) + BigInt(p), 0n)];
  }
  if (!text.includes(':')) return null;
  const [head = '', tail] = text.split('::');
  const a = head ? head.split(':') : [];
  const b = tail === undefined ? [] : tail ? tail.split(':') : [];
  const fill = tail === undefined ? 0 : 8 - a.length - b.length;
  const groups = [...a, ...Array.from({ length: fill }, () => '0'), ...b];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return [6, groups.reduce((acc, g) => (acc << 16n) + BigInt(Number.parseInt(g, 16)), 0n)];
}

export function parseNetwork(text: string): Net | null {
  const [addr = '', len] = text.split('/');
  const ip = parseIp(addr);
  if (!ip) return null;
  const [v, value] = ip;
  const bits = v === 4 ? 32 : 128;
  const prefix = len === undefined ? bits : Number(len);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) return null;
  const host = (1n << BigInt(bits - prefix)) - 1n;
  return { v, base: value & ~host, prefix };
}

export function netText(n: Net): string {
  if (n.v === 4) {
    const parts = [24n, 16n, 8n, 0n].map((sh) => String((n.base >> sh) & 255n));
    return `${parts.join('.')}/${n.prefix}`;
  }
  const groups = Array.from({ length: 8 }, (_, i) => ((n.base >> BigInt((7 - i) * 16)) & 0xffffn).toString(16));
  return `${groups.join(':').replace(/(^|:)0(:0)+(:|$)/, '::')}/${n.prefix}`;
}

// `net` lies inside `cover` (false across IP versions).
export function within(net: Net, cover: Net): boolean {
  if (net.v !== cover.v || net.prefix < cover.prefix) return false;
  const bits = net.v === 4 ? 32 : 128;
  const mask = ~((1n << BigInt(bits - cover.prefix)) - 1n);
  return (net.base & mask) === cover.base;
}
