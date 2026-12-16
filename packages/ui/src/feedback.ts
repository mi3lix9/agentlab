import { errorText } from '@agentlab/core/text-rules';
import { toast } from 'liquid-glass-ui-sdk';

// Every change says so in a toast: three to five words, with Undo while it can be undone. Errors stay until read.

export interface Say {
  /** Takes the change back; a rejection keeps the toast, showing why. */
  undo?: () => unknown;
  /** Another one action instead of Undo: "Open" for what was just made. */
  action?: { label: string; run: () => unknown };
  /** How long the toast stays (ms): the hub's own window when it holds the change. */
  for?: number;
  bad?: boolean;
  /** One toast per thing: a later one about the same `id` replaces it. */
  id?: string;
}

export function say(text: string, how: Say = {}) {
  const { undo, action } = how;
  return toast(text, {
    id: how.id,
    type: how.bad ? 'error' : 'success',
    duration: how.bad ? Infinity : (how.for ?? 4000),
    action: undo
      ? { label: 'Undo', onAction: () => undo() }
      : action
        ? { label: action.label, onAction: () => action.run() }
        : undefined,
  });
}

/** A failed action's toast: the hub's reason, kept until dismissed. */
export const sayError = (e: unknown, id?: string) => say(errorText(e), { bad: true, id });

/** Takes every toast away and the overlay entries they made; for tests, whose toasts outlive them in the one toaster. */
export function clearToasts() {
  toast.dismiss();
  // the kit doesn't export UI SDK's shared overlays, which UI SDK keeps on globalThis
  interface Overlays {
    entries: () => { id: string }[];
    unmount: (id: string) => void;
  }
  const overlays = (globalThis as Record<symbol, Overlays | undefined>)[Symbol.for('ui-sdk.overlays@1')];
  for (const { id } of overlays?.entries() ?? []) overlays?.unmount(id);
}
