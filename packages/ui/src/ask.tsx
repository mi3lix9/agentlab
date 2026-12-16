import { ConfirmDialog } from 'liquid-glass-ui-sdk';
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';

// One question at a time, asked before something that can't be taken back: "Restart Scout?" with what will happen.

export interface Question {
  title: string;
  /** What will happen, in a sentence. */
  text?: string;
  /** The confirming button's verb: "Restart", "Remove". */
  confirm: string;
  /** It removes or ends something: the button is red. */
  danger?: boolean;
  /** The other button, where "Cancel" would read as the action: "Keep it". */
  keep?: string;
}

const Ask = createContext<((q: Question) => Promise<boolean>) | null>(null);

/** Holds the one dialog every `useAsk` asks through. */
export function AskProvider({ children }: { children: ReactNode }) {
  const [asked, setAsked] = useState<Question | null>(null);
  const answer = useRef<((yes: boolean) => void) | null>(null);
  const ask = useCallback(
    (q: Question) =>
      new Promise<boolean>((resolve) => {
        answer.current?.(false);
        answer.current = resolve;
        setAsked(q);
      }),
    [],
  );
  return (
    <Ask.Provider value={ask}>
      {children}
      <ConfirmDialog
        open={asked !== null}
        title={asked?.title ?? ''}
        text={asked?.text}
        confirmLabel={asked?.confirm}
        cancelLabel={asked?.keep}
        destructive={asked?.danger}
        onAnswer={(yes) => {
          answer.current?.(yes);
          answer.current = null;
          setAsked(null);
        }}
      />
    </Ask.Provider>
  );
}

/** Asks a question and resolves to the answer: true when confirmed. */
export function useAsk(): (q: Question) => Promise<boolean> {
  const ask = useContext(Ask);
  if (!ask) throw new Error('useAsk outside AskProvider');
  return ask;
}
