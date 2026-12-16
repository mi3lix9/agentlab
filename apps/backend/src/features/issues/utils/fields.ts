// The fields of an issue that are checked by their value alone (the others, an assignee, a parent and a project, by what
// is on the board), and how a field's value reads as one line of the history.
import { ESTIMATES, PRIORITIES, type Actor, type EstimateScale } from '@agentlab/core/docket-model';
import { oneLine } from '@agentlab/core/text-rules';
import type { Field } from './types.ts';

export const FIELDS: Field[] = [
  'title',
  'body',
  'priority',
  'labels',
  'assignee',
  'estimate',
  'due',
  'parent',
  'project',
];

// The value the issue keeps, or why it can't be.
export type Checked = { value: unknown } | { problem: string };

export function checkedPlain(field: Field, value: unknown, estimates: EstimateScale): Checked {
  const text = typeof value === 'string' ? value : '';
  switch (field) {
    case 'title': {
      const title = oneLine(text).slice(0, 300);
      return title ? { value: title } : { problem: 'An issue needs a title.' };
    }
    case 'body':
      return { value: text.slice(0, 50_000) };
    case 'priority':
      return typeof value === 'number' && (PRIORITIES as readonly number[]).includes(value)
        ? { value }
        : { problem: 'Priority is 0 (none) to 4 (low).' };
    case 'labels': {
      const kept = new Map<string, string>();
      for (const v of Array.isArray(value) ? value : []) {
        const name = oneLine(String(v)).slice(0, 60);
        if (name && !kept.has(name.toLowerCase())) kept.set(name.toLowerCase(), name);
      }
      return { value: [...kept.values()].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())).slice(0, 30) };
    }
    case 'estimate': {
      if (value === null || value === undefined) return { value: null };
      const scale: readonly number[] = ESTIMATES[estimates];
      if (typeof value !== 'number' || (!scale.includes(value) && value !== 0)) {
        return { problem: `An estimate is one of ${scale.join(', ') || 'nothing (estimates are off)'}.` };
      }
      return { value };
    }
    case 'due':
      return text && !/^\d{4}-\d{2}-\d{2}$/.test(text) ? { problem: 'A due date is YYYY-MM-DD.' } : { value: text };
    case 'assignee':
    case 'parent':
    case 'project':
      return { value };
  }
}

// An issue's id, as a field holds it (a parent).
export const isIssueId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value);

// A field's value as one line of the history; `title`: the title of the issue it names, when it names one.
export function said(value: unknown, title?: string): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.join(', ').slice(0, 200);
  if (typeof value === 'object') {
    const a = value as Actor;
    return a.kind === 'person' ? a.email : a.companion ? `${a.agent}/${a.companion}` : a.agent;
  }
  if (isIssueId(value)) return title ?? value;
  return typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, 200) : '';
}
