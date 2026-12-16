import type { Answer, Extra } from '@/features/sessions/utils/types.ts';

export const TEXT = 'text/plain';
export const HTML = 'text/html; charset=utf-8';

export function answer(status: number, type: string, body: string, extra: Extra = []): Answer {
  return { status, type, body, extra };
}

// A redirect with these headers, its Location among them.
export function redirect(status: 302 | 303 | 308, extra: Extra): Answer {
  return answer(status, TEXT, '', extra);
}
