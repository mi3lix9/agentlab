// The one-shot message shown atop the Accounts page (set by a background step, taken by the next page load).
import type { Ctx } from '@/core/agent-ctx.ts';
import { fileText, removeTree, writeText } from '@/core/files.ts';

export function flash(ctx: Ctx, message: string): void {
  writeText(ctx.paths.flash, message);
}

export function takeFlash(ctx: Ctx): string {
  try {
    const message = fileText(ctx.paths.flash);
    removeTree(ctx.paths.flash);
    return message;
  } catch {
    return '';
  }
}
