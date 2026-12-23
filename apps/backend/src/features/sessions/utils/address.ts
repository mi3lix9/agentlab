// IPv4 addresses as the gate compares them: a socket's address (IPv4-mapped IPv6 included) against a CIDR.
const MAPPED = '::ffff:'; // an IPv4 peer on a dual-stack socket

export interface Range {
  base: number;
  size: number;
}

export function plain(address: string): string {
  return address.toLowerCase().startsWith(MAPPED) ? address.slice(MAPPED.length) : address;
}

// A dotted IPv4 address as an unsigned number; undefined for anything else (an IPv6 address).
export function numeric(address: string): number | undefined {
  const parts = address.split('.');
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return undefined;
    value = value * 256 + Number(part);
  }
  return value;
}

// An IPv4 CIDR ("10.207.0.0/16"); undefined for blank text or text that is none.
export function parseRange(cidr: string | undefined): Range | undefined {
  const [address = '', bits = ''] = (cidr ?? '').trim().split('/');
  const base = numeric(address);
  if (base === undefined || !/^\d{1,2}$/.test(bits) || Number(bits) > 32) return undefined;
  const size = 2 ** (32 - Number(bits));
  return { base: base - (base % size), size };
}

export function within(range: Range, address: string): boolean {
  const number = numeric(address);
  return number !== undefined && number >= range.base && number < range.base + range.size;
}
