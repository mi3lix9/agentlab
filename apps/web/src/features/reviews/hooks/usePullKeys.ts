import { useEffect } from 'react';
import { useEvent } from '@agentlab/ui';

const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
const dialogOpen = () => !!document.querySelector('[role="dialog"][data-open]:not([data-ending-style])');

/** What the keys do with the rows picked for watching together. */
export interface PickKeys {
  count: number;
  watch: () => void;
  clear: () => void;
}

/** The list's keys on a desktop: J and K move between the rows' titles, R and W press the focused row's Review and
 * Watch (W watches the picked rows when some are picked), X picks the focused row, Escape clears the pick, / goes to
 * the search (Enter is the focused title's own). */
export function usePullKeys({ count, watch, clear }: PickKeys) {
  const picked = useEvent(() => count);
  const watchPicked = useEvent(watch);
  const clearPicked = useEvent(clear);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || typing(e.target) || dialogOpen()) return;
      if (e.key === '/') {
        const field = document.querySelector<HTMLInputElement>('input[data-pull-search]');
        if (!field) return;
        e.preventDefault();
        field.focus();
        return;
      }
      if (e.key === 'Escape' && picked()) {
        e.preventDefault();
        clearPicked();
        return;
      }
      if (e.key === 'w' && picked()) {
        e.preventDefault();
        watchPicked();
        return;
      }
      const row = document.activeElement?.closest('[data-pull]');
      if (e.key === 'r' || e.key === 'w' || e.key === 'x') {
        const mark = { r: '[data-pull-review]', w: '[data-pull-watch]', x: '[data-pull-pick]' }[e.key];
        const press = row?.querySelector<HTMLElement>(mark);
        if (!press) return;
        e.preventDefault();
        press.click();
        return;
      }
      const step = e.key === 'j' ? 1 : e.key === 'k' ? -1 : 0;
      if (!step) return;
      const titles = [...document.querySelectorAll<HTMLElement>('[data-pull-open]')];
      const at = titles.findIndex((t) => t.closest('[data-pull]') === row);
      const to = at === -1 ? (step > 0 ? 0 : titles.length - 1) : Math.min(titles.length - 1, Math.max(0, at + step));
      if (!titles[to]) return;
      e.preventDefault();
      titles[to].focus();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [picked, watchPicked, clearPicked]);
}
