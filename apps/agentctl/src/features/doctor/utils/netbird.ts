// What doctor works out about NetBird from text: `netbird status --json`, and who each listed person is in NetBird.
import { emailKey } from '@agentlab/core/person-rules';
import type { Directory } from '@agentlab/platform/netbird';
import { isObject, str } from '@/core/util.ts';
import { parseObject } from './network.ts';

export interface NetbirdStatus {
  up: boolean; // the daemon answered
  connected: boolean; // it is connected to the management service
  address: string; // this machine's NetBird address, without the prefix length
  fqdn: string; // its name on the network's DNS domain
  version: string;
}

export function statusOf(json: string): NetbirdStatus {
  const status = parseObject(json);
  const management = isObject(status['management']) ? status['management'] : {};
  return {
    up: Object.keys(status).length > 0,
    connected: management['connected'] === true,
    address: str(status['netbirdIp'] ?? '').split('/')[0] ?? '',
    fqdn: str(status['fqdn'] ?? '')
      .replace(/\.+$/, '')
      .toLowerCase(),
    version: str(status['daemonVersion'] ?? ''),
  };
}

export interface PersonLink {
  email: string;
  problem: string; // '' when this person is linked to exactly one usable NetBird user
  fix: string;
  pinned: boolean;
}

// How each listed person maps to a NetBird user: by the id pinned for them, else by email (one match, a usable user).
export function personLinks(
  directory: Directory,
  people: readonly string[],
  pins: Record<string, string>,
): PersonLink[] {
  const users = [...directory.users.values()].filter((u) => !u.service);
  return people.map((who): PersonLink => {
    const email = emailKey(who);
    const pin = pins[email];
    if (pin !== undefined) {
      const user = directory.users.get(pin);
      if (!user)
        return {
          email,
          pinned: true,
          problem: `its pinned NetBird user ${pin} is gone`,
          fix: `remove or change its pin under [auth.netbird.users]`,
        };
      return user.usable
        ? { email, pinned: true, problem: '', fix: '' }
        : {
            email,
            pinned: true,
            problem: `its NetBird user ${pin} is blocked or not approved`,
            fix: 'approve the user in NetBird',
          };
    }
    const matches = users.filter((u) => u.email === email);
    if (matches.length === 0) {
      return {
        email,
        pinned: false,
        problem: 'no NetBird user has this email',
        fix: `invite ${email} in NetBird, or pin their user id under [auth.netbird.users]`,
      };
    }
    const [one] = matches;
    if (matches.length > 1 || !one) {
      return {
        email,
        pinned: false,
        problem: 'several NetBird users have this email',
        fix: 'pin the right one under [auth.netbird.users]',
      };
    }
    return {
      email,
      pinned: false,
      problem: `matched by email only (an email change would lose them): pin it`,
      fix: `under [auth.netbird.users] add: ${JSON.stringify(email)} = ${JSON.stringify(one.id)}`,
    };
  });
}
