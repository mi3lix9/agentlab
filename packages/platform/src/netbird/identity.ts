// Who a request is, from the NetBird peer it came from: the peer's owner is a NetBird user, and that user is one agentlab
// person, whatever device they use. The user's id is who they are (pinned in cluster.toml, so a changed email orphans
// no one); their email is the person's name in agentlab. A peer with no user, a service user, a blocked user and an
// address that is no peer at all are never a person.
import { emailKey } from '@agentlab/core/person-rules';
import type { Directory, NetbirdPeer, NetbirdUser } from './directory.ts';
import { normalizeAddress } from './directory.ts';

export interface Rules {
  people: ReadonlySet<string>; // agent owners and admins, lowercase emails
  admins: ReadonlySet<string>; // [auth] admins, lowercase emails
  pins: Readonly<Record<string, string>>; // person's email -> NetBird user id
  usersGroup: string; // peers in it may sign in without being listed ('' none)
  adminsGroup: string; // peers in it are admins ('' none)
}

export type Refusal =
  | 'unknown-peer' // the address is no NetBird peer
  | 'no-user' // a peer a setup key enrolled
  | 'unknown-user' // its user was removed
  | 'service-user'
  | 'blocked' // blocked, not approved or only invited
  | 'login-expired'
  | 'no-email'
  | 'email-pinned' // this email is another NetBird user's pinned person
  | 'not-set-up'; // a NetBird user with no place in this agentlab

export type Who =
  | { ok: true; email: string; userId: string; admin: boolean; listed: boolean; peer: string }
  | { ok: false; why: Refusal; email: string; detail: string };

const refuse = (why: Refusal, detail: string, email = ''): Who => ({ ok: false, why, email, detail });

// The person a NetBird user is: the one whose pinned id it is, else the one with its email (unless that email is pinned
// to another user), else nobody listed.
export function personOf(user: NetbirdUser, rules: Rules): { email: string } | { clash: string } | undefined {
  for (const [email, id] of Object.entries(rules.pins)) if (id === user.id) return { email: emailKey(email) };
  const email = emailKey(user.email);
  if (rules.pins[email] !== undefined) return { clash: email };
  return rules.people.has(email) ? { email } : undefined;
}

function inGroup(peer: NetbirdPeer, group: string): boolean {
  return group !== '' && peer.groups.includes(group);
}

export function whoIs(directory: Directory, address: string, rules: Rules): Who {
  const peer = directory.peers.get(normalizeAddress(address));
  if (!peer) return refuse('unknown-peer', 'the address is not a NetBird peer');
  if (!peer.userId) return refuse('no-user', `peer ${peer.name} has no user (a setup key enrolled it)`);
  const user = directory.users.get(peer.userId);
  if (!user) return refuse('unknown-user', `peer ${peer.name}'s user is not in the account any more`);
  if (user.service) return refuse('service-user', `peer ${peer.name} belongs to a service user`, user.email);
  if (!user.usable) return refuse('blocked', `${user.email || user.id} is blocked or not approved`, user.email);
  if (peer.loginExpired || peer.approvalRequired) {
    return refuse('login-expired', `peer ${peer.name} must sign in to NetBird again`, user.email);
  }
  const listed = personOf(user, rules);
  if (listed && 'clash' in listed) {
    return refuse('email-pinned', `${listed.clash} is pinned to another NetBird user`, user.email);
  }
  const admin = (email: string): boolean => rules.admins.has(email) || inGroup(peer, rules.adminsGroup);
  if (listed) {
    return {
      ok: true,
      email: listed.email,
      userId: user.id,
      admin: admin(listed.email),
      listed: true,
      peer: peer.name,
    };
  }
  const email = emailKey(user.email);
  if (!email.includes('@')) return refuse('no-email', `NetBird user ${user.id} has no email`);
  // not listed: only a group (users or admins) lets them in, as themselves and with no agent
  if (inGroup(peer, rules.usersGroup) || inGroup(peer, rules.adminsGroup)) {
    return { ok: true, email, userId: user.id, admin: admin(email), listed: false, peer: peer.name };
  }
  return refuse('not-set-up', `${email} is not set up on this agentlab`, email);
}
