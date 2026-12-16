// Text helpers several apps share; the ones the web app uses too live in core.
import { escapeRegExp } from '@agentlab/core/text-rules';

export { errorText, escapeRegExp, plural, shortName, shortVersion } from '@agentlab/core/text-rules';

// The first 7 characters of a commit SHA, as people read them.
export const shortSha = (sha: string): string => sha.slice(0, 7);

// Whether `text` names `name` as a whole word, a repository's or project's way: not inside a longer run of word
// characters and dashes.
export function namesWord(name: string, text: string, { ignoreCase = false } = {}): boolean {
  return new RegExp(`(?<![\\w-])${escapeRegExp(name)}(?![\\w-])`, ignoreCase ? 'i' : '').test(text);
}
