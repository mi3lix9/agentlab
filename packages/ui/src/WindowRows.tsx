import * as stylex from '@stylexjs/stylex';
import { useWindowVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

const styles = stylex.create({
  // the whole list's height, so the scroller's bar is right; only the rows near view are in it
  room: (height: number) => ({ position: 'relative', height }),
  list: { margin: 0, padding: 0, listStyle: 'none' },
  row: (top: number) => ({ position: 'absolute', insetInline: 0, top: 0, transform: `translateY(${top}px)` }),
});

/**
 * A long list that scrolls with the page, drawn only near the view: a <ul> named `label` whose rows are <li>s keyed by
 * `keys` (each also `data-card`), measured as drawn. Where it starts on the page is read once and again only when
 * the page's size changes, never per frame.
 */
export function WindowRows({
  label,
  keys,
  estimate,
  look,
  row,
}: {
  label: string;
  keys: string[];
  estimate: number;
  look?: stylex.StyleXStyles;
  row: (index: number) => ReactNode;
}) {
  const list = useRef<HTMLUListElement>(null);
  const [top, setTop] = useState(0);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const measure = () => {
      setTop(el.getBoundingClientRect().top + window.scrollY);
    };
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(document.body);
    return () => {
      seen.disconnect();
    };
  }, []);
  // its functions can't be memoized, and nothing here is
  // oxlint-disable-next-line react/incompatible-library
  const v = useWindowVirtualizer({
    count: keys.length,
    estimateSize: () => estimate,
    overscan: 10,
    scrollMargin: top,
    getItemKey: (i) => keys[i] ?? i,
  });
  const latest = useRef({ keys, v });
  useEffect(() => {
    latest.current = { keys, v };
  });
  useEffect(() => {
    const onReveal = (e: Event) => {
      const at = latest.current.keys.indexOf((e as CustomEvent<string>).detail);
      if (at === -1) return;
      e.preventDefault();
      latest.current.v.scrollToIndex(at, { align: 'center' });
    };
    window.addEventListener('reveal-row', onReveal);
    return () => {
      window.removeEventListener('reveal-row', onReveal);
    };
  }, []);
  const items = v.getVirtualItems();
  return (
    <ul ref={list} aria-label={label} {...stylex.props(styles.list, styles.room(v.getTotalSize()), look)}>
      {items.map((it) => (
        <li
          key={it.key}
          data-index={it.index}
          data-card={keys[it.index]}
          ref={v.measureElement}
          {...stylex.props(styles.row(it.start - top))}
        >
          {row(it.index)}
        </li>
      ))}
    </ul>
  );
}
