// A request from one of our services, told by its address on their shared network: the hub hears Docket's notices
// from Docket alone, and Docket serves its changes feed to the hub alone.
import { lookup } from 'node:dns/promises';

// Whether a request's address is one of the host's; looked up each time, as a container's address changes when it is
// recreated.
export async function fromHost(remote: string | undefined, host: string): Promise<boolean> {
  if (!remote) return false;
  const address = remote.replace(/^::ffff:/, '');
  try {
    return (await lookup(host, { all: true })).some((a) => a.address === address);
  } catch {
    return false;
  }
}
