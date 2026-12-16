import { guessSlack, type Link } from './settings';

// Linking a teammate's GitHub name from vacation mode's team: the same `github_people` pairs the Reviews link keeps.

export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** What a typed GitHub name is, trimmed and without a leading @ or a github.com address. */
export const loginOf = (typed: string) =>
  typed
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/^@/, '')
    .replace(/\/.*$/, '');

/** Who each linked GitHub name (lower case) belongs to. */
export const owners = (pairs: readonly Link[]) => new Map(pairs.map((p) => [p.github.toLowerCase(), p.slack]));

/** The pairs with `slack` linked to `login` and nothing else: their earlier names go, and so does anyone else's claim on it. */
export function withGithub(pairs: readonly Link[], slack: string, login: string): Link[] {
  const low = login.toLowerCase();
  return [...pairs.filter((p) => p.slack !== slack && p.github.toLowerCase() !== low), { github: login, slack }];
}

/** The pairs without any of `slack`'s names. */
export const withoutGithub = (pairs: readonly Link[], slack: string): Link[] => pairs.filter((p) => p.slack !== slack);

/** The GitHub names worth offering for a person: those nobody else is linked to, the ones that look like their name first. */
export function suggest(
  person: { value: string; label: string },
  known: readonly { login: string; avatar: string }[],
  pairs: readonly Link[],
): { login: string; avatar: string; likely: boolean }[] {
  const taken = owners(pairs);
  const free = known.filter((k) => {
    const to = taken.get(k.login.toLowerCase());
    return !to || to === person.value;
  });
  const unique = [...new Map(free.map((k) => [k.login.toLowerCase(), k])).values()];
  const likely = (login: string) => guessSlack(login, [person]) === person.value;
  return unique
    .map((k) => ({ ...k, likely: likely(k.login) }))
    .toSorted((a, b) => Number(b.likely) - Number(a.likely))
    .slice(0, 8);
}
