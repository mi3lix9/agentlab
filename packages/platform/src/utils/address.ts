// Networks only a host and its neighbours reach (a LAN, a VPN, a tailnet).
import { BlockList, isIP } from 'node:net';

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['100.64.0.0', 10],
] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv4');
}
PRIVATE.addSubnet('fc00::', 7, 'ipv6');

// Whether `host` is written as an address in one of those networks (a name never is, so none can point elsewhere).
export function isPrivateAddress(host: string): boolean {
  const family = isIP(host);
  return family !== 0 && PRIVATE.check(host, family === 4 ? 'ipv4' : 'ipv6');
}

// Whether `host` is written as an IPv4 or IPv6 address.
export function isAddress(host: string): boolean {
  return isIP(host) !== 0;
}
