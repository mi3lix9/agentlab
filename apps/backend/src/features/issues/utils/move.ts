// Moving issues to another board: which status an issue takes there.
import type { StatusRow } from '@/features/boards/index.ts';

// The color of a label an issue brings that neither board gave a color: Linear's light grey.
export const NEW_LABEL_COLOR = '#bec2c8';

// The target's status of the issue's role, else its type, else Backlog (undefined: the target has none of them).
export function statusIn(was: StatusRow | undefined, all: StatusRow[]): StatusRow | undefined {
  return (
    all.find((s) => was?.role && s.role === was.role) ??
    all.find((s) => s.type === was?.type) ??
    all.find((s) => s.role === 'backlog')
  );
}
