// a line this short ("Be brief.") may well say something else in each box
const MIN_LINE = 12;

const fold = (line: string) => line.trim().toLowerCase().replace(/\s+/g, ' ');

/** The lines of `b` that `a` already says (trimmed, case and spaces folded; lines of at least 12 characters), as
 * they read in `b`. */
export function overlaps(a: string, b: string): string[] {
  const inA = new Set(
    a
      .split('\n')
      .map(fold)
      .filter((l) => l.length >= MIN_LINE),
  );
  return b.split('\n').filter((l) => inA.has(fold(l)));
}

/** `text` without the given lines (compared folded), for "keep it in one box". */
export function without(text: string, lines: string[]): string {
  const drop = new Set(lines.map(fold));
  return text
    .split('\n')
    .filter((l) => !drop.has(fold(l)))
    .join('\n');
}
