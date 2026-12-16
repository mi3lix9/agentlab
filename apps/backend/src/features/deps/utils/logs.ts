// What a failed check's output says, cut to why: the dependency job keeps these lines with a hold.

// oxlint's "x rule: message" and its ",-[path:line:col]", a type error, a failed test, an error line
const SAYS_WHY = [/^\s*[x×] [\w-]*\(?[\w-]+\)?: /, /^\s*,-\[.+:\d+:\d+\]/, /^\s*\(fail\) /, /\bFAIL\b|✗/, /\berror\b/i];

// A check's output cut to what says why: its failed tests, lint findings and errors, else its last lines.
export function whyFailed(log: string): string {
  const lines = log.split('\n').map((l) => l.trimEnd());
  const said = lines.filter((l) => SAYS_WHY.some((r) => r.test(l)));
  return (said.length ? said.slice(0, 40) : lines.filter(Boolean).slice(-60)).join('\n');
}

// The code a failed check points at, as "path:line message": oxlint's findings and type errors, in the log's order.
export function problems(log: string): string[] {
  const lines = log.split('\n').map((l) => l.trim());
  const out: string[] = [];
  for (const [i, l] of lines.entries()) {
    const lint = /^[x×] (?:[\w-]+\()?([\w-]+)\)?: (.+)$/.exec(l);
    if (lint) {
      const at = lines
        .slice(i + 1, i + 4)
        .map((n) => /^,-\[(.+?):(\d+):\d+\]/.exec(n))
        .find(Boolean);
      out.push(`${at ? `${at[1]}:${at[2]} ` : ''}${lint[2]} (${lint[1]})`);
      continue;
    }
    const typed = /^(.+?)[(:](\d+)[,:]\d+\)?:? -? ?error (TS\d+): (.+)$/.exec(l);
    if (typed) out.push(`${typed[1]}:${typed[2]} ${typed[4]} (${typed[3]})`);
  }
  return out;
}
