// Picking one person out of the people a name matches, and saying who they are when it can't: the one rule every
// transport's findUser shares.

// A person a name matched. `id` is what findUser answers; `ref` is what the agent writes as "to" to mean this person.
export interface UserHit {
  id: string;
  ref: string;
  name: string;
  handle: string; // their @username; '' when they have none
  title: string; // their job title; '' when there is none
}

const SHOWN = 5;

// Is `why` (a findUser refusal) a name that matched several people, rather than nobody?
export function isAmbiguous(why: string): boolean {
  return /^".*" matches \d+ people: /s.test(why);
}

// What tells a hit apart from another of the same name: the id to write, the @handle and the title. Never an email.
export function describeHit(hit: UserHit): string {
  const handle = hit.handle && hit.handle.toLowerCase() !== hit.name.toLowerCase() ? `@${hit.handle}` : '';
  return `${hit.name} (${[hit.ref, handle, hit.title].filter(Boolean).join(', ')})`;
}

// [the id, ''] when one person is meant: one match, or of several exactly one that `prefer` (the people the task is
// about) names; else [null, why] listing each match so the next try can name one.
export function pickUser(
  text: string,
  hits: readonly UserHit[],
  prefer: readonly string[] = [],
): [string | null, string] {
  const only = hits.length === 1 ? hits[0] : undefined;
  if (only) return [only.id, ''];
  const near = hits.filter((h) => prefer.includes(h.id));
  const nearOnly = near.length === 1 ? near[0] : undefined;
  if (nearOnly) return [nearOnly.id, ''];
  const shown = (near.length > 1 ? near : hits).slice(0, SHOWN).map(describeHit).join('; ');
  const more = Math.max(0, (near.length > 1 ? near : hits).length - SHOWN);
  return [
    null,
    `"${text}" matches ${hits.length} people: ${shown}${more ? ` and ${more} more` : ''}. Write the id of the one you mean as "to".`,
  ];
}
