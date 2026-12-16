// The words of an issue a run is OK'd on: its title and body, and when a rewrite of them is no change.
import type { IssueRow } from './types.ts';

export function textOf(issue: Pick<IssueRow, 'title' | 'body'>): string {
  return `${issue.title}\n${issue.body}`;
}

// The same text once Linear's markdown rewrites are undone: its bullets (- * +), line ends, trailing spaces, escapes
// and blank-line runs. Only the words count as a change.
export function sameWords(a: string, b: string): boolean {
  const plain = (t: string) =>
    t
      .replace(/\r\n?/g, '\n')
      .replace(/\\([\\`*_{}[\]()#+\-.!>|~])/g, '$1')
      .replace(/^(\s*)[-*+](\s)/gm, '$1-$2')
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{2,}/g, '\n\n')
      .trim();
  return plain(a) === plain(b);
}
