// A sign-in's localhost redirect, opened inside the container (the owner's browser can't reach it).
import type { Ctx } from '@/core/agent-ctx.ts';

export async function openCallback(ctx: Ctx, url: string): Promise<void> {
  const full = url.startsWith('http') ? url : `http://${url}`;
  await ctx.sh.exec(['curl', '-s', '-o', '/dev/null', '--max-time', '20', full], { timeoutMs: 25_000 });
}
