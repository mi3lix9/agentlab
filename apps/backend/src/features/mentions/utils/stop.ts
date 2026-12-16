import type { Ctx } from '@/core/agent-ctx.ts';
import type { Chats } from '@/features/chats/index.ts';

// When the job is cancelled, the T3 chat it drives (as it stands then) is interrupted.
export function stopChatOn(cancelled: AbortSignal, ctx: Ctx, chats: Chats, thread: () => string | undefined): void {
  cancelled.addEventListener('abort', () => {
    const t = thread();
    if (t)
      void chats.stop(t).catch((error: unknown) => {
        ctx.log.error(`a cancelled job's chat ${t} could not be stopped:`, error);
      });
  });
}
