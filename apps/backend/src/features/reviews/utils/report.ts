// review.json -> a GitHub review; findings outside the PR side of a diff hunk go in the body (GitHub refuses them inline).
import { escapeRegExp } from '@agentlab/platform/utils/text';

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm;
const HUNK_LINE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const MAX_FINDINGS = 50;
export type Severity = 'blocking' | 'non-blocking';

// One normalised finding of review.json (clean).
export interface Finding {
  title: string;
  severity: Severity;
  lane: string;
  path: string;
  line: number | null;
  start_line: number | null;
  body: string;
  suggestion: string | null;
}

// An inline review comment as GitHub takes it.
export interface Inline {
  path: string;
  line: number;
  side: string;
  body: string;
  start_line?: number;
  start_side?: string;
}

export interface FilePatch {
  path: string;
  patch: string;
}

// [first, last] PR-side line ranges of a file's diff hunks.
export function hunks(patch: string | null | undefined): [number, number][] {
  return [...(patch ?? '').matchAll(HUNK)].map((m) => {
    const s = Number(m[1]);
    return [s, s + Number(m[2] ?? 1) - 1];
  });
}

// The diff lines a comment sits on, with `around` lines either side (the PR side's numbering), for the hub.
export function excerpt(
  patch: string,
  line: number | null | undefined,
  start: number | null = null,
  around = 3,
  most = 16,
): string {
  if (!patch || !line) return '';
  const lo = (start || line) - around;
  const hi = line + around;
  let next = 0;
  const out: string[] = [];
  for (const row of patch.split(/\r?\n/)) {
    const m = HUNK_LINE.exec(row);
    if (m) {
      next = Number(m[1]);
      continue;
    }
    if (row.startsWith('-')) {
      if (lo <= next && next <= hi) out.push(row);
      continue;
    }
    if (lo <= next && next <= hi) out.push(row);
    next += 1;
  }
  return out.slice(0, most).join('\n');
}

export function placeable(
  files: Iterable<FilePatch>,
  path: string,
  line: number,
  start: number | null = null,
): boolean {
  const ranges = hunks([...files].find((f) => f.path === path)?.patch ?? '');
  const lo = start || line;
  return ranges.some(([a, b]) => a <= lo && lo <= line && line <= b);
}

export function header(f: Finding): string {
  const mark = f.severity === 'blocking' ? '`🔴 blocking`' : '`🟠 non-blocking`';
  return `**${f.title}** | ${mark} | \`§ ${f.lane}\``;
}

// Python's str(v or '').
function text(v: unknown): string {
  if (v === null || v === undefined || v === false || v === '' || v === 0) return '';
  if (typeof v === 'string') return v;
  return typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
}

// Python's int(v) for a positive line number, else null.
function positive(v: unknown): number | null {
  let n: number;
  if (typeof v === 'number') n = Math.trunc(v);
  else if (typeof v === 'boolean') n = Number(v);
  else if (typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v)) n = Number.parseInt(v, 10);
  else return null;
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Normalised findings from review.json; malformed ones dropped.
export function clean(raw: unknown): Finding[] {
  const out: Finding[] = [];
  for (const f of Array.isArray(raw) ? raw.slice(0, MAX_FINDINGS) : []) {
    if (typeof f !== 'object' || f === null || Array.isArray(f)) continue;
    const x = f as Record<string, unknown>;
    if (!text(x['title']).trim() || !text(x['body']).trim()) continue;
    const line = positive(x['line']);
    const start = positive(x['start_line']);
    out.push({
      title: text(x['title']).trim().slice(0, 150),
      severity: x['severity'] === 'blocking' ? 'blocking' : 'non-blocking',
      lane: (text(x['lane']) || 'correctness').replace(/[^\p{L}\p{N}_ -]/gu, '').slice(0, 30) || 'correctness',
      path: text(x['path']).trim().replace(/^\/+/, ''),
      line,
      start_line: start && line && start < line ? start : null,
      body: text(x['body']).trim().slice(0, 4000),
      suggestion: typeof x['suggestion'] === 'string' ? x['suggestion'] : null,
    });
  }
  return out.sort((a, b) => Number(a.severity !== 'blocking') - Number(b.severity !== 'blocking'));
}

export function permalink(
  repo: string,
  head: string,
  f: { path: string; line: number | null; start_line?: number | null },
): string {
  const lines = f.start_line ? `#L${f.start_line}-L${f.line}` : f.line ? `#L${f.line}` : '';
  return `https://github.com/${repo}/blob/${head}/${f.path}${lines}`;
}

// [review body, inline comments] for a review of `head`.
export function build(
  findings: Iterable<Finding>,
  files: readonly FilePatch[],
  repo: string,
  head: string,
  extra = '',
): [string, Inline[]] {
  const inline: Inline[] = [];
  const rest: string[] = [];
  for (const f of findings) {
    let body = `${header(f)}\n\n${f.body}`;
    if (f.path && f.line && placeable(files, f.path, f.line, f.start_line)) {
      if (f.suggestion !== null) body += `\n\n\`\`\`suggestion\n${f.suggestion.replace(/\n+$/, '')}\n\`\`\``;
      const c: Inline = { path: f.path, line: f.line, side: 'RIGHT', body };
      if (f.start_line) Object.assign(c, { start_line: f.start_line, start_side: 'RIGHT' });
      inline.push(c);
    } else {
      rest.push(body + (f.path ? `\n\n${permalink(repo, head, f)}` : ''));
    }
  }
  const body = rest.join('\n\n---\n\n');
  return [[body, extra].filter(Boolean).join('\n\n'), inline];
}

// A local screenshot reference: ![alt](/tmp/name.png), `/tmp/name.png`, or <img src="name.png" ...>.
function mention(name: string, flags = ''): RegExp {
  const n = escapeRegExp(name);
  return new RegExp(
    `!\\[(?<alt>[^\\]]*)\\]\\((?:[^)\\s:]*/)?${n}\\)` +
      `|\`(?:[^\`\\s]*/)?${n}\`` +
      `|(?<tag><img\\b[^>]*?\\bsrc=")(?:[^"\\s:]*/)?${n}(?<rest>"[^>]*>)`,
    flags,
  );
}

export function mentions(text: string, name: string): boolean {
  return mention(name).test(text);
}

function alt(name: string): string {
  const dot = name.lastIndexOf('.');
  return (dot > -1 ? name.slice(0, dot) : name).replace(/[-_]+/g, ' ');
}

// The QA report with local screenshots replaced by their uploaded urls ({file name: url}), or marked not attached.
export function qaBody(text: string, urls: Readonly<Record<string, string>>, missing: Iterable<string> = []): string {
  let out = text;
  for (const [name, url] of Object.entries(urls)) {
    out = out.replace(mention(name, 'g'), (...args: unknown[]) => {
      const groups = args.at(-1) as { alt?: string; tag?: string; rest?: string };
      if (groups.tag) return `${groups.tag}${url}${groups.rest ?? ''}`;
      return `![${groups.alt || alt(name)}](${url})`;
    });
  }
  for (const name of missing) out = out.replace(mention(name, 'g'), () => `_(screenshot not attached: ${name})_`);
  return out;
}

export const QA_WORDS: Readonly<Record<string, string>> = {
  pass: 'verified',
  fail: 'found problems',
  partial: 'partly verified',
  skipped: 'not needed',
  waiting: 'waits for the fixes',
};

function qaWord(verdict: unknown): string | undefined {
  return typeof verdict === 'string' && Object.hasOwn(QA_WORDS, verdict) ? QA_WORDS[verdict] : undefined;
}

// What follows the findings in the review body.
export function closing(
  findings: readonly Finding[],
  limitation: string,
  verdict: unknown,
  qaUrl: string,
  models = '',
): string {
  const lines: string[] = [];
  if (!findings.length && limitation) {
    lines.push('**No problems found in what was checked, but part of this PR was not checked.**');
  }
  if (limitation) lines.push(`**Not checked:** ${limitation}`);
  if (verdict === 'waiting')
    lines.push('**QA:** not run yet. Fix what blocks, ask for another review, and it runs then.');
  if (qaUrl) lines.push(`**QA:** ${qaWord(verdict) ?? 'report'} · [full report](${qaUrl})`);
  if (models) lines.push(`**Models:** ${models}`);
  return lines.join('\n\n');
}

// How QA ended, for the review that was posted while it still ran.
export const qaEnd = (verdict: unknown, qaUrl: string): string =>
  closing([], '', verdict, qaUrl) || `**QA:** ${qaWord(verdict) ?? 'no result'}`;

// A finding comment's severity, from its header(); a comment without one counts as blocking.
export function severityOf(comment: string): Severity {
  return (comment.split('\n')[0] ?? '').includes('`🟠 non-blocking`') ? 'non-blocking' : 'blocking';
}

// '2 findings (1 blocking) · 1 earlier finding still open · QA verified' style line; standing: the severities of
// earlier findings this review left open.
export function summary(
  findings: readonly Finding[],
  qa: Readonly<Record<string, unknown>> | null,
  standing: readonly Severity[] = [],
): string {
  const n = findings.length;
  const blocking = findings.filter((f) => f.severity === 'blocking').length;
  const fresh = standing.length ? 'new ' : '';
  let out = !n
    ? `no ${fresh}findings`
    : `${n} ${fresh}finding${n !== 1 ? 's' : ''}` + (blocking ? ` (${blocking} blocking)` : '');
  if (standing.length) {
    const held = standing.filter((x) => x === 'blocking').length;
    const s = standing.length !== 1 ? 's' : '';
    const kind = held === standing.length ? 'blocking ' : '';
    const some = held > 0 && held < standing.length ? ` (${held} blocking)` : '';
    out += ` · ${standing.length} earlier ${kind}finding${s} still open${some}`;
  }
  const word = qaWord(qa?.['verdict']);
  if (word) out += ` · QA ${word}`;
  return out;
}
