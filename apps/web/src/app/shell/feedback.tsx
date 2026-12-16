import { useMemo, type ReactNode } from 'react';
import { FeedbackContext, type Feedback } from '@/shared/hooks/feedback';
import { say, sayError, useAsk } from '@agentlab/ui';

/** "Archive this issue? It leaves the board." as a question's title and what follows it. */
function split(text: string): { title: string; text?: string } {
  const at = text.indexOf('? ');
  return at === -1 ? { title: text } : { title: text.slice(0, at + 1), text: text.slice(at + 2) };
}

/** What the api hooks (useDocketAct, useAct) say and ask, through the hub's toasts and its one dialog. */
export function FeedbackBridge({ children }: { children: ReactNode }) {
  const ask = useAsk();
  const value = useMemo<Feedback>(
    () => ({
      toast: (msg, bad) => say(msg, { bad }),
      confirm: (text, how) => ask({ ...split(text), confirm: how.action, danger: how.danger, keep: how.keep }),
      undoable: (msg, until, undo) =>
        say(msg, {
          undo: () =>
            undo().then(
              (words) => say(words),
              (e: unknown) => sayError(e),
            ),
          for: Math.max(1000, until - Date.now()),
        }),
      offer: (msg, label, run, id) => say(msg, { action: { label, run }, id, for: Infinity }),
    }),
    [ask],
  );
  return <FeedbackContext.Provider value={value}>{children}</FeedbackContext.Provider>;
}
