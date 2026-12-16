// A GitHub pull request as people write it: owner/repo#123 or a github.com/<owner>/<repo>/pull/<n> link.

export interface PrRef {
  repo: string; // owner/repo
  number: number;
}

const LINK = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/;
const SHORT = /^\s*([\w.-]+\/[\w.-]+)#(\d+)\s*$/;
const SHORT_BARE = /^\s*((?:[\w.-]+\/)?[\w.-]+)#(\d+)\s*$/;

// The whole text as owner/repo#123 (no link); `bare` also takes repo#123, whose `repo` then has no owner.
export function shortPr(text: string, { bare = false } = {}): PrRef | undefined {
  const m = (bare ? SHORT_BARE : SHORT).exec(text);
  return m?.[1] && m[2] ? { repo: m[1], number: Number(m[2]) } : undefined;
}

// The PR a text names: a link anywhere in it, or the whole text as owner/repo#123.
export function prRef(text: string): PrRef | undefined {
  const m = LINK.exec(text);
  return m?.[1] && m[2] ? { repo: m[1], number: Number(m[2]) } : shortPr(text);
}

// The link of a pull request: https://github.com/owner/repo/pull/123.
export function prUrl(pr: PrRef): string {
  return `https://github.com/${pr.repo}/pull/${pr.number}`;
}

// Every PR a text links, in order (each as often as it is linked).
export function prLinks(text: string): PrRef[] {
  return [...text.matchAll(new RegExp(LINK.source, 'g'))].map((m) => ({ repo: m[1] ?? '', number: Number(m[2]) }));
}
