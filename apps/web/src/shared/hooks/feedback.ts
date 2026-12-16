import { createContext, useContext } from 'react';

/** What a confirm asks: `text` is the question ("Restart Scout? …"), `action` the confirming button's word, `danger`
 * when it removes or ends something. */
export interface Confirm {
  text: string;
  action: string;
  danger?: boolean;
  keep?: string; // the other button's word, where "Cancel" would read as the action ("Keep it")
}

/** Toasts and confirmations (ui/feedback's FeedbackProvider shows them); here so src/api's useAct can use them. */
export interface Feedback {
  toast: (msg: string, bad?: boolean, pending?: boolean) => void;
  confirm: (text: string, how: Omit<Confirm, 'text'>) => Promise<boolean>;
  /** `msg` with a countdown to `until` (ms) and an Undo; `undo` resolves to what to say, or rejects with why not.
   * `lead` starts the countdown's line ("Goes out in" 4 s). */
  undoable: (msg: string, until: number, undo: () => Promise<string>, lead?: string) => void;
  /** `msg` with one action (`label`), kept until it is pressed or dismissed; `id` shows it once. */
  offer: (msg: string, label: string, run: () => void, id: string) => void;
}

export const FeedbackContext = createContext<Feedback | null>(null);

export function useFeedback(): Feedback {
  const f = useContext(FeedbackContext);
  if (!f) throw new Error('useFeedback outside FeedbackProvider');
  return f;
}
